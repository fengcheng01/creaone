/**
 * CreaOne 沉浸式可视化编排指挥台（Studio）主视图组件
 * 集「设计态 · 编排画布」与「运行态 · 实时指挥台」于一体：
 * - 左栏：内置/自定义编排模板切换、副本克隆、节点库面板、运行态遥测与异构引擎图例
 * - 中央：工程级双层 SVG+React 画布、运行态状态横幅、底部活跃 Agent 排序监控条
 * - 右栏：属性检查器（双向同步编排配置）与三泳道轨迹 / 实时输出 / Diff & Checkpoint 回滚抽屉
 */

import { focusAdjacentButton } from "../../utils/buttonNavigation";
import { WorkflowIcon } from "../ui/WorkflowIcon";
import { Select } from "../ui/Select";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UsageBadge } from "../UsageBadge";
import { ConfirmDialog } from "../ConfirmDialog";
import { FileConflictCompare } from "../FileConflictCompare";
import { fileConflictConfirmation } from "../../utils/fileConflictPreview";
import { apiClient } from "../../api/client";
import { ChevronLeft, ChevronRight, PanelLeft, PanelRight } from "lucide-react";
import type {
  FileConflictPreviewData,
  OrchestrationPreflightResult,
  ProjectActionId,
  ProjectActionPresetSummary,
  WorkflowGraphEdge,
  WorkflowGraphNode,
  WorkflowGraphRecord,
  WorkflowRunMode
} from "../../types/contract";
import { useWorkbench } from "../../stores/workbench";
import {
  WORKFLOW_MODE_OPTIONS,
  orchestrationImplementationMode,
  orchestrationRoleMeta,
  isWorkflowRunActive,
  resolveWorkflowCurrentPhaseLabel,
  resolveWorkflowHaltReasonLabel,
  resolveWorkflowStatusMeta
} from "../../utils/orchestration";
import {
  DISPLAY_ONLY_GRAPH_EDITABLE,
  autoLayoutStandardGraph,
  createDraftGraphEdge,
  createDraftGraphNode,
  createFallbackWorkflowGraphsState,
  projectWorkflowRunVisuals,
  resolveStudioEngineColor,
  validateWorkflowGraphDraft
} from "../../utils/workflowGraph";
import { approvalButtonLabel, selectStudioPendingApprovals } from "../../utils/approvals";
import { ApprovalApplicants } from "../ApprovalApplicants";
import { canAllowSessionForApproval, resolveSessionGrantLabel } from "../../utils/permissions";
import { isWorkflowValidationPresetAvailable } from "../../utils/projectActions";
import { GraphCanvas, type StudioSelection } from "./GraphCanvas";
import { reviewChecks, withReviewChecks } from "../../../../common/workflow-routing";
import { ExecutionRules } from "./ExecutionRules";
import {
  NodeInspectorDrawer,
  type RuntimeDrawerRequest,
  type RuntimeDrawerTab
} from "./NodeInspectorDrawer";
import { WorkflowRecoveryPanel } from "./WorkflowRecoveryPanel";
import { DagStudioOverlay } from "./DagStudioOverlay";
import { workflowRunInterrupted } from "../../../../common/workflow-recovery";
import { editableGraphKey, reconcileGraphSave } from "../../utils/studioGraphDraft";
import { chooseOption } from "../../utils/appDialog";
import { confirmLeaveStudio, registerStudioLeaveHandler } from "../../utils/studioLeaveGuard";
import {
  summarizeWorkflowReviewIssues,
  toWorkflowReviewIssueView,
  type WorkflowReviewIssueView
} from "../../../../common/workflow-review";

/** 深拷贝编排图记录，确保草稿编辑不污染原始状态 */
function cloneGraphRecord(graph: WorkflowGraphRecord): WorkflowGraphRecord {
  return {
    ...graph,
    nodes: graph.nodes.map((n) => ({ ...n })),
    edges: graph.edges.map((e) => ({ ...e }))
  };
}

function MonitorDock({ children, open, onToggle }: {
  children: React.ReactNode;
  open: boolean;
  onToggle: () => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  React.useLayoutEffect(() => {
    const el = strip.current;
    if (!el || !track.current) return;
    const update = () => {
      setCanLeft(el.scrollLeft > 1);
      setCanRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 1);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    observer.observe(track.current);
    el.addEventListener("scroll", update);
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", update);
    };
  }, [open]);

  const page = (direction: number) => {
    const el = strip.current;
    if (el) el.scrollBy({ left: direction * el.clientWidth * 0.8 });
  };

  return (
    <div className="studio-monitor-dock">
      <div className="studio-monitor-dock-head">
        <button type="button" className="studio-monitor-toggle" aria-expanded={open} onClick={onToggle}
          title="优先显示需人工干预、运行中和检出问题的节点。点击节点可在画布中定位。">
          <span>节点状态</span>
          <span>{open ? "▾ 收起" : "▸ 展开"}</span>
        </button>
        {open && (canLeft || canRight) && (
          <div className="studio-monitor-paging" role="group" aria-label="滚动节点状态条">
            <span>可横向滚动</span>
            <button type="button" className="icon-btn" aria-label="向左查看更多节点" disabled={!canLeft}
              onClick={() => page(-1)}><ChevronLeft size={15} /></button>
            <button type="button" className="icon-btn" aria-label="向右查看更多节点" disabled={!canRight}
              onClick={() => page(1)}><ChevronRight size={15} /></button>
          </div>
        )}
      </div>
      {open && (
        <div className="studio-monitor-strip" ref={strip}>
          <div className="studio-monitor-track" ref={track}>{children}</div>
        </div>
      )}
    </div>
  );
}

export const OrchestratorStudio: React.FC = () => {
  const {
    activeSession,
    studioMode,
    setStudioMode,
    studioSelectedNodeId,
    setStudioSelectedNodeId,
    studioSelectedRunId,
    closeOrchestratorStudio,
    dagStudioOpen,
    dagStudioTarget,
    openDagStudio,
    closeDagStudio,
    workflowGraphsState,
    orchestrationPresets,
    orchestrationProfile,
    harnesses,
    models,
    sessionWorkflows,
    hasActiveWorkflow,
    isStreaming,
    messageQueue,
    checkpoints,
    pendingApprovals,
    resolvingApprovalIds,
    resolveApproval,
    refreshWorkflowGraphs,
    createWorkflowGraph,
    updateWorkflowGraph,
    activateWorkflowGraph,
    resetWorkflowGraph,
    deleteWorkflowGraph,
    openSettings,
    preflightOrchestration,
    startWorkflow,
    queueWorkflow,
    retryWorkflowStage,
    continueWorkflow,
    recoverWorkflow,
    approveWorkflow,
    abortWorkflow,
    exportWorkflowMarkdown,
    revertCheckpoint,
    setRightTab,
    rightCollapsed,
    toggleRightPanel,
    pushToast
  } = useWorkbench();

  const activeServerGraph = useMemo(() => {
    const fallback = createFallbackWorkflowGraphsState(
      orchestrationPresets,
      orchestrationProfile
    );
    const list = workflowGraphsState.graphs.length > 0 ? workflowGraphsState.graphs : fallback.graphs;
    return (
      list.find((g) => g.id === workflowGraphsState.activeGraphId) ??
      list[0] ??
      fallback.graphs[0]
    );
  }, [orchestrationPresets, orchestrationProfile, workflowGraphsState]);

  const allGraphs = useMemo(() => {
    if (workflowGraphsState.graphs.length > 0) return workflowGraphsState.graphs;
    return createFallbackWorkflowGraphsState(orchestrationPresets, orchestrationProfile).graphs;
  }, [orchestrationPresets, orchestrationProfile, workflowGraphsState.graphs]);

  // 本地草稿图状态
  const [draftGraph, setDraftGraph] = useState<WorkflowGraphRecord>(() =>
    cloneGraphRecord(activeServerGraph)
  );
  const [isDirty, setIsDirty] = useState(false);
  const dirtyRef = useRef(false);
  const setDraftDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
    setIsDirty(dirty);
  }, []);
  const [savingGraph, setSavingGraph] = useState(false);

  const [railOpen, setRailOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(Boolean(studioSelectedNodeId) || studioMode === "runtime");
  useEffect(() => {
    if (!railOpen || !inspectorOpen) return;
    const narrow = window.matchMedia("(max-width: 900px)");
    const keepInspector = () => { if (narrow.matches) setRailOpen(false); };
    keepInspector();
    narrow.addEventListener("change", keepInspector);
    return () => narrow.removeEventListener("change", keepInspector);
  }, [railOpen, inspectorOpen]);

  // 画布选中与聚焦信号
  const [selected, setSelected] = useState<StudioSelection>(() =>
    studioSelectedNodeId
      ? { kind: "node", id: studioSelectedNodeId }
      : { kind: "node", id: activeServerGraph.nodes[2]?.id ?? activeServerGraph.nodes[0]?.id ?? "n-fe" }
  );
  const [focusNodeSignal, setFocusNodeSignal] = useState<{ nodeId: string; seq: number } | null>(null);
  const focusSeqRef = useRef(0);
  const [runtimeViewRequest, setRuntimeViewRequest] = useState<RuntimeDrawerRequest | null>(null);
  const runtimeViewSeqRef = useRef(0);
  // 记录画布内部点击同步到 store 的节点 ID，避免内部选区变化反推画布平移居中
  const internalSelectedNodeIdRef = useRef<string | null>(null);

  // 运行态观测状态与草稿同步引用（避免在状态更新函数内发起网络持久化副作用）
  const [selectedRunId, setSelectedRunId] = useState<string | null>(() => studioSelectedRunId);
  const draftGraphRef = useRef(draftGraph);
  useEffect(() => {
    draftGraphRef.current = draftGraph;
  }, [draftGraph]);

  /** 外部点击具体流水线卡片打开指挥台时，切换观察对应运行实例 */
  useEffect(() => {
    if (studioSelectedRunId) {
      setSelectedRunId(studioSelectedRunId);
    }
  }, [studioSelectedRunId]);
  const [monitorOpen, setMonitorOpen] = useState(true);
  const [submittingApproval, setSubmittingApproval] = useState(false);
  const [validationPresets, setValidationPresets] = useState<ProjectActionPresetSummary[]>([]);
  const [selectedValidationActions, setSelectedValidationActions] = useState<ProjectActionId[]>([]);
  const [abortingRun, setAbortingRun] = useState(false);
  const [exportingRun, setExportingRun] = useState(false);
  const [revertingCheckpointId, setRevertingCheckpointId] = useState<string | null>(null);
  const [conflictPrompt, setConflictPrompt] = useState<{
    checkpointId: string;
    filePath?: string;
    message: string;
    preview?: FileConflictPreviewData;
  } | null>(null);

  // 新建副本与快捷启动弹窗状态
  const [cloneModalOpen, setCloneModalOpen] = useState(false);
  const [cloneNameInput, setCloneNameInput] = useState("");
  const [cloneDescInput, setCloneDescInput] = useState("");
  const [cloning, setCloning] = useState(false);

  const [rulesOpen, setRulesOpen] = useState(false);
  const [quickStartOpen, setQuickStartOpen] = useState(false);
  const [missingRoles, setMissingRoles] = useState<OrchestrationPreflightResult["missing"]>([]);
  const [deleteTarget, setDeleteTarget] = useState<WorkflowGraphRecord | null>(null);
  const [deletedCopy, setDeletedCopy] = useState<WorkflowGraphRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [quickPrompt, setQuickPrompt] = useState("");
  const [quickMode, setQuickMode] = useState<WorkflowRunMode>("full");
  const [startingRun, setStartingRun] = useState(false);

  /** 打开指挥台时同步拉取一次最新服务端图集合 */
  useEffect(() => {
    void refreshWorkflowGraphs();
  }, [refreshWorkflowGraphs]);

  /** 当服务端激活图切换或当前无未保存脏编辑时同步草稿 */
  useEffect(() => {
    if (!isDirty || draftGraph.id !== activeServerGraph.id) {
      setDraftGraph(cloneGraphRecord(activeServerGraph));
      setDraftDirty(false);
    }
  }, [activeServerGraph, draftGraph.id, isDirty]);

  /** 外部通过 openOrchestratorStudio 指定聚焦节点时，同步选中并平移居中（画布内部点击不触发） */
  useEffect(() => {
    if (!studioSelectedNodeId) {
      internalSelectedNodeIdRef.current = null;
      return;
    }
    if (internalSelectedNodeIdRef.current === studioSelectedNodeId) {
      internalSelectedNodeIdRef.current = null;
      return;
    }
    internalSelectedNodeIdRef.current = null;
    setSelected({ kind: "node", id: studioSelectedNodeId });
    focusSeqRef.current += 1;
    setFocusNodeSignal({ nodeId: studioSelectedNodeId, seq: focusSeqRef.current });
  }, [studioSelectedNodeId]);

  /** 选中的运行态流水线（默认当前会话最新一条） */
  const observedRun = useMemo(() => {
    if (sessionWorkflows.length === 0) return null;
    if (selectedRunId) {
      const matched = sessionWorkflows.find((r) => r.id === selectedRunId);
      if (matched) return matched;
    }
    return sessionWorkflows[0] ?? null;
  }, [selectedRunId, sessionWorkflows]);

  const latestObservedReview = observedRun?.reviews.at(-1) ?? null;
  const currentReviewIssues = useMemo<WorkflowReviewIssueView[]>(
    () => (latestObservedReview?.issues ?? [])
      .map(toWorkflowReviewIssueView)
      .filter((issue): issue is WorkflowReviewIssueView => Boolean(issue)),
    [latestObservedReview]
  );
  const currentIssueSummary = useMemo(
    () => summarizeWorkflowReviewIssues(currentReviewIssues),
    [currentReviewIssues]
  );

  const [retryingStage, setRetryingStage] = useState(false);
  const [recoveringRun, setRecoveringRun] = useState(false);
  /** 单独重跑某个阶段（可就地覆盖引擎/模型/思考等级） */
  const handleRetryStage = async (
    role: "planner" | "frontend" | "backend" | "reviewer",
    override: {
      harnessId?: string;
      modelId?: string;
      modelSource?: "inherit" | "native" | "creaone";
      sharedConnectionId?: string;
      reasoning?: "auto" | "low" | "medium" | "high";
      confirmRouteChange?: boolean;
    }
  ) => {
    if (!observedRun || retryingStage) return;
    setRetryingStage(true);
    try {
      await retryWorkflowStage(observedRun.id, role, override);
    } finally {
      setRetryingStage(false);
    }
  };

  const [continuingRun, setContinuingRun] = useState(false);
  /** 从当前进度继续流水线（审测→返工→交付），是否继续由实际审测结论决定。 */
  const handleContinueRun = async () => {
    if (!observedRun || continuingRun) return;
    setContinuingRun(true);
    try {
      await continueWorkflow(observedRun.id);
    } finally {
      setContinuingRun(false);
    }
  };

  /** 核对已完成阶段并从中断处恢复运行 */
  const handleRecoverRun = async () => {
    if (!observedRun || recoveringRun) return;
    setRecoveringRun(true);
    try {
      await recoverWorkflow(observedRun.id);
    } finally {
      setRecoveringRun(false);
    }
  };

  /** 过滤当前会话在指挥台运行态需要处理的工具风险审批队列 */
  const studioPendingApprovals = useMemo(
    () => selectStudioPendingApprovals(pendingApprovals, observedRun),
    [observedRun, pendingApprovals]
  );

  /** 运行态优先渲染流水线冻结的 graphSnapshot，确保历史运行与当时拓扑严格一致 */
  const displayGraph = useMemo(() => {
    if (studioMode === "runtime" && observedRun?.graphSnapshot) {
      return observedRun.graphSnapshot;
    }
    return draftGraph;
  }, [draftGraph, observedRun, studioMode]);

  /** 判断当前观测流水线是否存在运行中阶段，仅在运行期间启动 1s 实时跑表定时器 */
  const hasRunningNode = useMemo(() => {
    if (studioMode !== "runtime" || !observedRun) return false;
    if (observedRun.stages.some((s) => s.status === "running")) return true;
    return (
      observedRun.status === "planning" ||
      observedRun.status === "implementing" ||
      observedRun.status === "reviewing" ||
      observedRun.status === "fixing"
    );
  }, [observedRun, studioMode]);

  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!hasRunningNode) return;
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => {
      setLiveNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningNode]);

  useEffect(() => {
    setSelectedValidationActions([]);
  }, [observedRun?.id, observedRun?.round, observedRun?.status]);

  useEffect(() => {
    if (observedRun?.status !== "awaiting_approval" || !activeSession) {
      setValidationPresets([]);
      return;
    }
    let cancelled = false;
    void apiClient
      .getWorkspaceProjectActions(activeSession.workspaceId)
      .then((response) => {
        if (!cancelled) {
          setValidationPresets(response.presets.filter((preset) =>
            isWorkflowValidationPresetAvailable(preset, response.config.trusted)));
        }
      })
      .catch(() => {
        if (!cancelled) setValidationPresets([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSession, observedRun?.status]);

  /** 计算运行态各节点、边与监控条投影 */
  const runtimeProjection = useMemo(
    () =>
      projectWorkflowRunVisuals(observedRun, displayGraph, {
        nowMs: liveNowMs,
        pendingApprovals: studioPendingApprovals
      }),
    [displayGraph, liveNowMs, observedRun, studioPendingApprovals]
  );
  const observedReviewNodeId = displayGraph.nodes.find(node => node.role === "reviewer")?.id ?? "n-review";
  const issueOwnerSummary = currentIssueSummary.owners
    .map(owner => `${owner.label} ${owner.count}`)
    .join(" · ");

  /** 封装选区变化：仅同步选中状态至 WorkbenchContext，不触发画布自动跳回聚焦 */
  const handleSelect = useCallback(
    (next: StudioSelection) => {
      const nextNodeId = next?.kind === "node" ? next.id : null;
      internalSelectedNodeIdRef.current = nextNodeId;
      setSelected(next);
      if (next) setInspectorOpen(true);
      setStudioSelectedNodeId(nextNodeId);
    },
    [setStudioSelectedNodeId]
  );

  /** 聚焦并居中定位画布上指定节点（用于监控条跳转、新建节点与横幅定位） */
  const focusCanvasNode = useCallback(
    (nodeId: string) => {
      internalSelectedNodeIdRef.current = nodeId;
      setSelected({ kind: "node", id: nodeId });
      setInspectorOpen(true);
      setStudioSelectedNodeId(nodeId);
      focusSeqRef.current += 1;
      setFocusNodeSignal({ nodeId, seq: focusSeqRef.current });
    },
    [setStudioSelectedNodeId]
  );

  const openRuntimeView = useCallback(
    (nodeId: string, tab: RuntimeDrawerTab = "output", section?: RuntimeDrawerRequest["section"]) => {
      focusCanvasNode(nodeId);
      runtimeViewSeqRef.current += 1;
      setRuntimeViewRequest({
        tab,
        section,
        seq: runtimeViewSeqRef.current
      });
    },
    [focusCanvasNode]
  );

  const commitDraftGraph = useCallback((next: WorkflowGraphRecord, dirty = true) => {
    const cloned = cloneGraphRecord(next);
    draftGraphRef.current = cloned;
    setDraftGraph(cloned);
    if (dirty) setDraftDirty(true);
    return cloned;
  }, [setDraftDirty]);

  /** 持久化保存当前草稿图至服务端 */
  const persistDraftGraph = useCallback(
    async (graphToSave: WorkflowGraphRecord, silentInvalid = false): Promise<boolean> => {
      const validation = validateWorkflowGraphDraft(graphToSave.nodes, graphToSave.edges);
      if (!validation.valid) {
        if (!silentInvalid) {
          pushToast(validation.errors[0] || "编排拓扑校验未通过", "error");
        }
        return false;
      }
      setSavingGraph(true);
      try {
        const checks = reviewChecks(graphToSave);
        const requestedKey = editableGraphKey(graphToSave);
        const sentGraph = {
          ...cloneGraphRecord(graphToSave),
          ...(checks.length ? { nodes: withReviewChecks(graphToSave, checks).nodes } : {}),
        };
        const sentKey = editableGraphKey(sentGraph);
        const updated = await updateWorkflowGraph(sentGraph.id, {
          ...(sentGraph.builtin ? {} : { name: sentGraph.name }),
          description: sentGraph.description,
          nodes: sentGraph.nodes,
          edges: sentGraph.edges,
          execution: sentGraph.execution,
          activate: true
        });
        if (updated) {
          const current = draftGraphRef.current;
          const reconciled = reconcileGraphSave(
            current,
            sentGraph,
            updated,
            [sentKey, requestedKey],
          );
          if (reconciled.apply) {
            const saved = cloneGraphRecord(reconciled.graph);
            draftGraphRef.current = saved;
            setDraftGraph(saved);
            setDraftDirty(false);
          } else if (reconciled.newerEdits) {
            // 保存请求在途时继续编辑：保留较新的草稿，绝不让旧响应覆盖它。
            setDraftDirty(true);
            pushToast("发送时的版本已保存，保存期间的新修改仍保留为未保存草稿", "info");
          }
          return true;
        }
        return false;
      } finally {
        setSavingGraph(false);
      }
    },
    [pushToast, updateWorkflowGraph]
  );

  const confirmReplaceDraft = useCallback(async (): Promise<boolean> => {
    if (!dirtyRef.current) return true;
    const choice = await chooseOption({
      title: "编排有尚未保存的修改",
      description: "可以保存当前草稿后离开，也可以明确放弃。保存期间继续产生的修改会保留在草稿中并阻止离开。",
      options: [
        { id: "save", label: "保存并离开", description: "保存当前画布并同步到服务端" },
        { id: "discard", label: "放弃修改并离开", description: "恢复上次保存的版本，不保存当前草稿" },
      ],
      cancelLabel: "继续编辑",
    });
    if (!choice) return false;
    if (choice === "discard") return true;
    if (choice !== "save") return false;
    const saved = await persistDraftGraph(draftGraphRef.current, false);
    if (!saved) return false;
    if (dirtyRef.current) {
      pushToast("保存期间又产生了新修改，当前草稿已保留，请再次确认离开", "info");
      return false;
    }
    return true;
  }, [persistDraftGraph, pushToast]);

  useEffect(() => registerStudioLeaveHandler(confirmReplaceDraft), [confirmReplaceDraft]);

  /** 节点拖拽移动回调（松手 commit 时仅在副作用层触发一次持久化，避免 StrictMode 双次 PATCH） */
  const handleMoveNode = useCallback(
    (nodeId: string, x: number, y: number, commit: boolean) => {
      if (commit) {
        const current = draftGraphRef.current;
        const next: WorkflowGraphRecord = {
          ...current,
          nodes: current.nodes.map((n) => (n.id === nodeId ? { ...n, x, y } : n))
        };
        draftGraphRef.current = next;
        setDraftGraph(next);
        void persistDraftGraph(next, true);
        return;
      }
      const current = draftGraphRef.current;
      commitDraftGraph({
        ...current,
        nodes: current.nodes.map((n) => (n.id === nodeId ? { ...n, x, y } : n))
      });
    },
    [commitDraftGraph, persistDraftGraph]
  );

  /** 端口连线新增回调 */
  const handleConnectNodes = useCallback(
    (fromNodeId: string, toNodeId: string) => {
      if (draftGraph.edges.some((e) => e.from === fromNodeId && e.to === toNodeId)) {
        pushToast("这两个节点之间已存在连线", "info");
        return;
      }
      const nextEdge = createDraftGraphEdge(fromNodeId, toNodeId, draftGraph.edges);
      commitDraftGraph({
        ...draftGraphRef.current,
        edges: [...draftGraphRef.current.edges, nextEdge]
      });
      setSelected({ kind: "edge", id: nextEdge.id });
      pushToast("已创建新连线，记得点击「保存拓扑」同步配置");
    },
    [commitDraftGraph, draftGraph.edges, pushToast]
  );

  /** 恢复标准工程排布 */
  const handleAutoLayout = useCallback(() => {
    const current = draftGraphRef.current;
    commitDraftGraph({
      ...current,
      nodes: autoLayoutStandardGraph(current.nodes, !!current.execution)
    });
    pushToast("已恢复标准工程级自动排布");
  }, [commitDraftGraph, pushToast]);

  /** 添加新画布节点 */
  const handleAddNode = useCallback(
    (kind: "role" | "gate" | "merge") => {
      if (draftGraph.nodes.length >= 32) {
        pushToast("单张拓扑图最多支持 32 个节点", "error");
        return;
      }
      const nextNode = createDraftGraphNode(kind, draftGraph.nodes);
      commitDraftGraph({
        ...draftGraphRef.current,
        nodes: [...draftGraphRef.current.nodes, nextNode]
      });
      focusCanvasNode(nextNode.id);
      pushToast(`已添加节点「${nextNode.title}」`);
    },
    [commitDraftGraph, draftGraph.nodes.length, focusCanvasNode, pushToast]
  );

  /** 更新单节点属性 */
  const handleUpdateNode = useCallback((nodeId: string, patch: Partial<WorkflowGraphNode>) => {
    const current = draftGraphRef.current;
    commitDraftGraph({
      ...current,
      nodes: current.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n))
    });
  }, [commitDraftGraph]);

  /** 保存单个节点配置并立即持久化（运行时/设计态均可用，并同步到编排 profile） */
  const handleSaveNodeConfig = useCallback(
    async (nodeId: string, patch: Partial<WorkflowGraphNode>) => {
      const current = draftGraphRef.current;
      const next: WorkflowGraphRecord = {
        ...current,
        nodes: current.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n))
      };
      commitDraftGraph(next);
      const ok = await persistDraftGraph(next);
      if (ok) pushToast("已保存该节点配置（引擎 / 模型 / 思考等级）");
      else pushToast("节点配置保存失败", "error");
    },
    [commitDraftGraph, persistDraftGraph, pushToast]
  );

  /** 删除单节点及其关联连线 */
  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      if (draftGraph.nodes.length <= 1) {
        pushToast("拓扑图至少需保留 1 个节点", "error");
        return;
      }
      const current = draftGraphRef.current;
      commitDraftGraph(reviewChecks(current).some(n => n.id === nodeId)
        ? withReviewChecks(current, reviewChecks(current).filter(n => n.id !== nodeId)) : ({
        ...current,
        nodes: current.nodes.filter((n) => n.id !== nodeId),
        edges: current.edges.filter((e) => e.from !== nodeId && e.to !== nodeId)
      }));
      handleSelect(null);
      pushToast("已移除节点及其关联连线");
    },
    [commitDraftGraph, draftGraph.nodes.length, handleSelect, pushToast]
  );

  /** 更新连线属性 */
  const handleUpdateEdge = useCallback((edgeId: string, patch: Partial<WorkflowGraphEdge>) => {
    const current = draftGraphRef.current;
    commitDraftGraph({
      ...current,
      edges: current.edges.map((e) => (e.id === edgeId ? { ...e, ...patch } : e))
    });
  }, [commitDraftGraph]);

  /** 删除连线 */
  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      const current = draftGraphRef.current;
      commitDraftGraph({
        ...current,
        edges: current.edges.filter((e) => e.id !== edgeId)
      });
      handleSelect(null);
      pushToast("已删除连线");
    },
    [commitDraftGraph, handleSelect, pushToast]
  );

  /** 切换激活图模板 */
  const handleActivateGraph = useCallback(
    async (graphId: string) => {
      if (graphId === draftGraph.id && !isDirty) return;
      if (dirtyRef.current && !(await confirmReplaceDraft())) return;
      const res = await activateWorkflowGraph(graphId);
      if (res) {
        commitDraftGraph(res.graph, false);
        const defaultNode = res.graph.nodes[2] ?? res.graph.nodes[0];
        if (defaultNode) {
          handleSelect({ kind: "node", id: defaultNode.id });
        }
      }
    },
    [activateWorkflowGraph, commitDraftGraph, confirmReplaceDraft, draftGraph.id, handleSelect, isDirty]
  );

  /** 重置内置图为默认 7 节点 10 边结构 */
  const handleResetBuiltinGraph = useCallback(async () => {
    if (!draftGraph.builtin) return;
    if (dirtyRef.current && !(await confirmReplaceDraft())) return;
    const reset = await resetWorkflowGraph(draftGraph.id);
    if (reset) {
      commitDraftGraph(reset, false);
    }
  }, [commitDraftGraph, confirmReplaceDraft, draftGraph.builtin, draftGraph.id, resetWorkflowGraph]);

  /** 删除自定义图副本 */
  const handleDeleteCustomGraph = async () => {
    if (!deleteTarget || deleteTarget.builtin || deleting) return;
    setDeleting(true);
    try {
      if (await deleteWorkflowGraph(deleteTarget.id)) {
        setDeletedCopy(deleteTarget);
        setDraftDirty(false);
        setDeleteTarget(null);
      }
    } finally {
      setDeleting(false);
    }
  };

  const restoreDeletedCopy = async () => {
    if (!deletedCopy || cloning) return;
    const { name, description, nodes, edges, execution } = deletedCopy;
    setCloning(true);
    try {
      if (await createWorkflowGraph({ name, description, nodes, edges, execution, activate: false })) {
        setDeletedCopy(null);
      }
    } finally {
      setCloning(false);
    }
  };

  /** 提交新建自定义副本 */
  const handleCreateCloneSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = cloneNameInput.trim();
    if (!name || cloning) return;
    setCloning(true);
    try {
      const created = await createWorkflowGraph({
        name,
        description: cloneDescInput.trim() || `基于「${draftGraph.name}」派生的自定义编排拓扑`,
        sourceGraphId: draftGraph.id,
        nodes: draftGraph.nodes,
        edges: draftGraph.edges,
        execution: draftGraph.execution,
        activate: true
      });
      if (created) {
        setDraftGraph(cloneGraphRecord(created));
        setDraftDirty(false);
        setCloneModalOpen(false);
        setCloneNameInput("");
        setCloneDescInput("");
      }
    } finally {
      setCloning(false);
    }
  };

  /** 门禁审批决策（批准 / 重规划 / 拒绝） */
  const handleGateDecision = useCallback(
    async (decision: "approve" | "revise" | "reject", feedback?: string) => {
      if (!observedRun || submittingApproval) return;
      setSubmittingApproval(true);
      try {
        await approveWorkflow(observedRun.id, {
          decision,
          ...(feedback ? { feedback } : {}),
          ...(decision === "approve" && selectedValidationActions.length
            ? { validationActions: selectedValidationActions }
            : {})
        });
      } finally {
        setSubmittingApproval(false);
      }
    },
    [approveWorkflow, observedRun, selectedValidationActions, submittingApproval]
  );

  /** 在指挥台内直接发起新的闭环流水线 */
  const handleQuickStartWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    const prompt = quickPrompt.trim();
    if (!prompt || startingRun) return;
    const shouldQueue = isStreaming || hasActiveWorkflow || Boolean(messageQueue?.items.length);
    setStartingRun(true);
    try {
      if (shouldQueue) {
        if (await queueWorkflow({ prompt, mode: quickMode })) {
          setQuickStartOpen(false);
          setQuickPrompt("");
        }
        return;
      }
      setMissingRoles([]);
      const preflight = await preflightOrchestration({ mode: quickMode });
      if (!preflight) return;
      if (!preflight.ok) {
        setMissingRoles(preflight.missing);
        return;
      }
      const run = await startWorkflow({ prompt, mode: quickMode });
      if (run) {
        setSelectedRunId(run.id);
        setStudioMode("runtime");
        setQuickStartOpen(false);
        setQuickPrompt("");
      }
    } finally {
      setStartingRun(false);
    }
  };

  /** 处理 Git Checkpoint 回滚（含 40901 外部冲突确认） */
  const handleRevertCheckpoint = useCallback(
    async (checkpointId: string, filePath?: string) => {
      if (revertingCheckpointId) return;
      setRevertingCheckpointId(checkpointId);
      try {
        const res = await revertCheckpoint(checkpointId, filePath, false);
        if (res.conflict) {
          setConflictPrompt({
            checkpointId,
            filePath,
            message: res.message || "目标文件已被外部修改，是否强制覆盖回滚该 Checkpoint？",
            preview: res.preview
          });
        }
      } finally {
        setRevertingCheckpointId(null);
      }
    },
    [revertCheckpoint, revertingCheckpointId]
  );

  const handleConfirmForceCheckpoint = async () => {
    if (!conflictPrompt || revertingCheckpointId || !conflictPrompt.preview?.files.length) return;
    const pending = conflictPrompt;
    const confirmation = fileConflictConfirmation(pending.preview);
    setRevertingCheckpointId(pending.checkpointId);
    try {
      const result = await revertCheckpoint(pending.checkpointId, pending.filePath, true, confirmation);
      setConflictPrompt(result.conflict
        ? {
          ...pending,
          message: result.message || pending.message,
          preview: result.preview
        }
        : null);
    } finally {
      setRevertingCheckpointId(null);
    }
  };

  /** 跳转到对话工作台右侧 Diff 面板 */
  const handleJumpToRightDiff = useCallback(async () => {
    if (!(await confirmLeaveStudio())) return;
    setRightTab("diff");
    if (rightCollapsed) toggleRightPanel();
    closeOrchestratorStudio();
  }, [closeOrchestratorStudio, setRightTab, rightCollapsed, toggleRightPanel]);

  // 引擎图例列表
  const legendEngines = useMemo(
    () => harnesses.map((h) => resolveStudioEngineColor(h.id, harnesses)),
    [harnesses]
  );

  // 运行态横幅元数据
  const runStatusMeta = observedRun ? resolveWorkflowStatusMeta(observedRun.status, observedRun.haltReason) : null;
  const haltText = observedRun ? resolveWorkflowHaltReasonLabel(observedRun.haltReason) : "";
  const isRunActive = observedRun ? isWorkflowRunActive(observedRun.status) : false;
  // 若运行已停止但最后阶段是「已完成」，说明是熔断后重跑成功，旧的 errorMessage 已过期，不应再展示
  const lastStageStatus = observedRun && observedRun.stages.length > 0
    ? observedRun.stages[observedRun.stages.length - 1].status
    : undefined;
  const retriedAfterHalt = Boolean(observedRun && !isRunActive && !observedRun.haltReason &&
    lastStageStatus === "completed");
  const isInterruptedRecovery = Boolean(observedRun && observedRun.status === "cancelled" && workflowRunInterrupted(observedRun));

  return (
    <div className="studio-root" data-unsaved={isDirty || savingGraph} data-view-transition="">
      {/* 指挥台次级工具栏 */}
      <div className="studio-topbar">
        <div className="studio-brand-group">
          <button className="icon-btn" aria-expanded={railOpen} onClick={() => {
            if (!railOpen && window.matchMedia("(max-width: 900px)").matches) setInspectorOpen(false);
            setRailOpen(!railOpen);
          }}>
            <PanelLeft size={15} /> {studioMode === "design" ? "模板" : "进度"}
          </button>
          {studioMode === "design" && !draftGraph.builtin ? (
            <input
              className="studio-inline-title-input"
              value={draftGraph.name}
              onChange={(e) => {
                setDraftGraph((prev) => ({ ...prev, name: e.target.value }));
                setDraftDirty(true);
              }}
              aria-label="自定义编排图名称"
            />
          ) : (
            <strong className="studio-graph-name">{displayGraph.name}</strong>
          )}
          {studioMode === "design" && isDirty && (
            <span className="studio-dirty-pill">● 未保存修改</span>
          )}
        </div>

        {/* 中央模式切换胶囊：设计态 vs 运行态 */}
        <nav className="studio-mode-switcher" onKeyDown={focusAdjacentButton} role="tablist" aria-label="编排指挥台模式">
          <button
            type="button"
            role="tab"
            aria-selected={studioMode === "design"}
            className={`studio-mode-tab ${studioMode === "design" ? "active" : ""}`}
            onClick={() => setStudioMode("design")}
          >
            设计
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={studioMode === "runtime"}
            className={`studio-mode-tab ${studioMode === "runtime" ? "active" : ""}`}
            onClick={() => setStudioMode("runtime")}
          >
            {hasActiveWorkflow && (
              <span
                className={`studio-live-dot ${
                  observedRun?.status === "awaiting_approval" ? "waiting" : "running"
                }`}
              />
            )}
            运行
          </button>
        </nav>

        {/* 右侧上下文操作按钮组 */}
        <div className="studio-topbar-actions">
          <button type="button" className="btn btn-subtle studio-btn-sm" onClick={() => openDagStudio()}>
            自由编排
          </button>
          {studioMode === "runtime" && observedRun && <UsageBadge turnId={observedRun.turnId} />}
          {studioMode === "design" ? (
            <>
              <button type="button" className="btn btn-accent studio-btn-sm" disabled={savingGraph}
                onClick={() => setRulesOpen(true)}>执行规则与试运行</button>
              {isDirty || savingGraph ? (
                <button
                  type="button"
                  className="btn btn-subtle studio-btn-sm"
                  disabled={savingGraph || !isDirty}
                  onClick={() => void persistDraftGraph(draftGraph, false)}
                >
                  {savingGraph ? "保存中…" : "保存并同步"}
                </button>
              ) : (
                <span className="studio-sync-status" role="status">已同步</span>
              )}
              <button
                type="button"
                className="btn btn-subtle studio-btn-sm"
                onClick={() => {
                  setCloneNameInput(`${draftGraph.name} 副本`);
                  setCloneDescInput(draftGraph.description);
                  setCloneModalOpen(true);
                }}
              >
                创建副本
              </button>
              {draftGraph.builtin ? (
                <button
                  type="button"
                  className="btn btn-subtle studio-btn-sm"
                  onClick={() => void handleResetBuiltinGraph()}
                  title="恢复为标准 7 节点 10 边默认拓扑"
                >
                  恢复默认
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-danger studio-btn-sm"
                  onClick={() => setDeleteTarget(draftGraph)}
                >
                  删除副本
                </button>
              )}
            </>
          ) : (
            <>
              {sessionWorkflows.length > 1 && (
                <Select
                  aria-label="选择观测的流水线实例"
                  className="studio-run-select"
                  value={observedRun?.id ?? ""}
                  onChange={(e) => setSelectedRunId(e.target.value)}
                >
                  {sessionWorkflows.map((run) => (
                    <Select.Option key={run.id} value={run.id}>
                      [{resolveWorkflowStatusMeta(run.status, run.haltReason).label}] {run.prompt.slice(0, 22)}
                    </Select.Option>
                  ))}
                </Select>
              )}
              {!hasActiveWorkflow && (
                <button
                  type="button"
                  className="btn btn-accent studio-btn-sm"
                  disabled={isDirty || savingGraph}
                  title={isDirty ? "请先在设计页保存当前画布" : undefined}
                  onClick={() => { setMissingRoles([]); setQuickStartOpen(true); }}
                >
                  启动任务
                </button>
              )}
              {observedRun && (
                <button
                  type="button"
                  className="btn btn-subtle studio-btn-sm"
                  disabled={exportingRun}
                  onClick={async () => {
                    setExportingRun(true);
                    try {
                      await exportWorkflowMarkdown(observedRun.id);
                    } finally {
                      setExportingRun(false);
                    }
                  }}
                >
                  {exportingRun ? "导出中…" : "📥 导出 .md"}
                </button>
              )}
              {observedRun && isRunActive && (
                <button
                  type="button"
                  className="btn btn-danger studio-btn-sm"
                  disabled={abortingRun}
                  onClick={async () => {
                    setAbortingRun(true);
                    try {
                      await abortWorkflow(observedRun.id);
                    } finally {
                      setAbortingRun(false);
                    }
                  }}
                >
                  {abortingRun ? "中止中…" : "■ 中止流水线"}
                </button>
              )}
            </>
          )}
          <button className="icon-btn" aria-expanded={inspectorOpen} onClick={() => setInspectorOpen(!inspectorOpen)}>
            <PanelRight size={15} /> {studioMode === "design" ? "属性" : "详情"}
          </button>
        </div>
      </div>

      {deletedCopy && (
        <div className="studio-deleted-copy" role="status">
          <span>已删除「{deletedCopy.name}」</span>
          <button className="btn btn-subtle studio-btn-sm" disabled={cloning}
            onClick={() => void restoreDeletedCopy()}>恢复为新副本</button>
          <button className="icon-btn" aria-label="关闭恢复提示" disabled={cloning}
            onClick={() => setDeletedCopy(null)}>×</button>
        </div>
      )}

      {/* 主工作区：左栏 + 中间画布舞台 + 右侧检查/观测抽屉 */}
      <div className={`studio-workspace-body ${railOpen ? "" : "hide-rail"} ${inspectorOpen ? "" : "hide-inspector"}`}>
        {/* 左栏 */}
        <aside className="studio-left-rail">
          {studioMode === "design" ? (
            <>
              <div className="studio-rail-section-title">
                <span>编排模板</span>
                <button
                  type="button"
                  className="btn btn-subtle studio-btn-xs"
                  onClick={() => {
                    setCloneNameInput(`${draftGraph.name} 副本`);
                    setCloneDescInput("");
                    setCloneModalOpen(true);
                  }}
                >
                  + 新建
                </button>
              </div>
              <div className="studio-preset-list">
                {allGraphs.map((g) => {
                  const isActive = g.id === workflowGraphsState.activeGraphId;
                  const roleSummary = g.nodes
                    .filter((item) => ["planner", "frontend", "backend", "reviewer"].includes(item.role))
                    .sort((left, right) => {
                      const order = ["planner", "frontend", "backend", "reviewer"];
                      return order.indexOf(left.role) - order.indexOf(right.role);
                    })
                    .map((n) => {
                      const roleId = n.role;
                      const label =
                        roleId === "planner"
                          ? "规"
                          : roleId === "frontend"
                            ? g.execution?.implementationMode === "unified" ? "统" : "前"
                            : roleId === "backend"
                              ? "后"
                              : "审";
                      const eng = resolveStudioEngineColor(n?.harnessId, harnesses);
                      return `${label}:${eng.shortLabel}`;
                    });
                  return (
                    <button
                      key={g.id}
                      type="button"
                      className={`studio-preset-card ${isActive ? "active" : ""}`}
                      onClick={() => void handleActivateGraph(g.id)}
                    >
                      <div className="studio-preset-card-top">
                        <span className="studio-preset-name">{g.name}</span>
                        <span className={`studio-preset-tag ${g.builtin ? "" : "custom"}`}>
                          {g.builtin ? (isActive ? "当前激活" : "内置") : "自定义"}
                        </span>
                      </div>
                      <div className="studio-preset-desc">{g.description}</div>
                      <div className="studio-preset-engines-row">
                        {roleSummary.map((chip, idx) => (
                          <span key={idx} className="studio-mini-chip">
                            {chip}
                          </span>
                        ))}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* 只开放标准节点间的执行规则。 */}
              {DISPLAY_ONLY_GRAPH_EDITABLE && (
                <>
                  <div className="studio-rail-section-title" style={{ marginTop: 6 }}>
                    <span>添加画布节点</span>
                  </div>
                  <div className="studio-palette-grid">
                    <button
                      type="button"
                      className="studio-palette-btn"
                      onClick={() => handleAddNode("role")}
                    >
                      <WorkflowIcon role="custom" />
                      <div>
                        <strong>+ Agent 角色节点</strong>
                        <span>绑定异构引擎与独立工具权限</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="studio-palette-btn"
                      onClick={() => handleAddNode("gate")}
                    >
                      <WorkflowIcon role="gate" />
                      <div>
                        <strong>+ 门禁 / 审测节点</strong>
                        <span>配置人工确认与失败回跳</span>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="studio-palette-btn"
                      onClick={() => handleAddNode("merge")}
                    >
                      <WorkflowIcon role="merge" />
                      <div>
                        <strong>+ Worktree 合并点</strong>
                        <span>自动合并并留存 Checkpoint</span>
                      </div>
                    </button>
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              <div className="studio-rail-section-title">
                <span>闭环运行遥测</span>
                <span className="studio-mini-chip">
                  当前第 {observedRun?.round ?? 0} 轮
                </span>
              </div>

              <div className="studio-run-summary-box">
                <div style={{ fontSize: "var(--ui-font-control)", fontWeight: 700 }}>
                  {observedRun
                    ? `${runStatusMeta?.label ?? ""} · ${resolveWorkflowCurrentPhaseLabel(
                        observedRun.currentPhase,
                        observedRun.status
                      )}`
                    : "当前会话暂无流水线"}
                </div>
                <div style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-secondary)", lineHeight: 1.5 }}>
                  {observedRun
                    ? observedRun.prompt
                    : "在对话输入 /orchestrate 或点击上方「启动任务」后，将在此实时呈现每一步执行轨迹。"}
                </div>
                <div className="studio-metric-grid">
                  <div className="studio-metric-cell">
                    <label>阶段记录</label>
                    <strong>{observedRun?.stages.length ?? 0}</strong>
                  </div>
                  <div className="studio-metric-cell">
                    <label>审测轮次</label>
                    <strong>
                      {observedRun ? `第 ${observedRun.round} 轮` : "尚未开始"}
                    </strong>
                  </div>
                  <div className="studio-metric-cell">
                    <label>检查点</label>
                    <strong>{observedRun?.checkpointIds.length ?? 0}</strong>
                  </div>
                  <div className="studio-metric-cell">
                    <label>活跃节点</label>
                    <strong>{runtimeProjection.activeNodeCount}</strong>
                  </div>
                </div>
              </div>

              {sessionWorkflows.length > 0 && (
                <>
                  <div className="studio-rail-section-title" style={{ marginTop: 4 }}>
                    <span>本会话运行历史 ({sessionWorkflows.length})</span>
                  </div>
                  <div className="studio-run-history-list">
                    {sessionWorkflows.slice(0, 8).map((run) => {
                      const meta = resolveWorkflowStatusMeta(run.status, run.haltReason);
                      const isSel = run.id === observedRun?.id;
                      return (
                        <button
                          key={run.id}
                          type="button"
                          className={`studio-run-history-item ${isSel ? "active" : ""}`}
                          onClick={() => setSelectedRunId(run.id)}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                            <strong className="studio-run-history-prompt">{run.prompt}</strong>
                            <span className={`workflow-status-pill tone-${meta.tone}`}>
                              {meta.label}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}

          {/* 异构引擎图例 */}
          <div style={{ marginTop: "auto", paddingTop: 8 }}>
            <div className="studio-rail-section-title">
              <span>异构引擎图例</span>
            </div>
            <div className="studio-preset-engines-row">
              {legendEngines.map((eng) => (
                <span
                  key={eng.id}
                  className="studio-engine-badge"
                  style={{ background: eng.softBg, color: eng.color, fontSize: "var(--ui-font-caption)" }}
                >
                  <i style={{ background: eng.color }} />
                  {eng.shortLabel}
                </span>
              ))}
            </div>
          </div>
        </aside>

        {/* 中央画布舞台 + 运行态横幅 + 底部监控条 */}
        <section className="studio-canvas-stage-wrap">
          {studioMode === "runtime" && observedRun && (
            <div
              className={`studio-runtime-banner ${
                isInterruptedRecovery
                  ? "recovery"
                  : observedRun.status === "awaiting_approval"
                  ? "gate-waiting"
                  : observedRun.loopTriggered ||
                      observedRun.status === "fixing" ||
                      observedRun.status === "halted" ||
                      observedRun.status === "failed"
                    ? "looping"
                    : observedRun.status === "completed"
                      ? "completed"
                      : ""
              }`}
            >
              {observedRun.status === "awaiting_approval" ? (
                <>
                  <div className="studio-plan-confirmation">
                    <div>
                      <strong>🛡️ 人工确认门禁：</strong>
                      规划已完成，是否按本次执行规则开始实现？
                    </div>
                    <div className="studio-plan-policy">
                      <span>本次运行允许读取项目、在各自隔离 Worktree 中实现。</span>
                      {validationPresets.filter((preset) => preset.enabled).map((preset) => {
                        const checked = selectedValidationActions.includes(preset.id);
                        return (
                          <label key={preset.id} className="studio-plan-validation-option" title={preset.description}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={submittingApproval}
                              onChange={() =>
                                setSelectedValidationActions((current) =>
                                  checked ? current.filter((id) => id !== preset.id) : [...current, preset.id]
                                )
                              }
                            />
                            <span style={{ display: "grid", gap: 2 }}>
                              <strong>{preset.label}</strong>
                              <small>{preset.description}</small>
                            </span>
                          </label>
                        );
                      })}
                      <small>
                        {validationPresets.some((preset) => preset.enabled)
                          ? "勾选的项目验证预设会作为本次运行的必需验证：未通过，或验证通过后又改动文件导致结果过期时，禁止交付。同一预设在本运行及失败重跑中免重复确认；脚本、参数、目录或运行时变化，以及重启恢复后不继承。"
                          : "未找到已信任的 Maven 预设，或项目根可用的 npm ci / build / test 预设；安装依赖、构建和测试仍会分别按需确认。"}
                      </small>
                      <small className="studio-plan-validation-note">
                        未勾选时，需求文字里的“必须测试”等表述不会自动成为系统强制门禁；需要强制验证请在此勾选。
                      </small>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn btn-green studio-btn-sm"
                      disabled={submittingApproval}
                      onClick={() => void handleGateDecision("approve")}
                    >
                      ✓ 批准并开发
                    </button>
                    <button
                      type="button"
                      className="btn btn-subtle studio-btn-sm"
                      disabled={submittingApproval}
                      onClick={() => focusCanvasNode(displayGraph.nodes.find(node => node.role === "gate")?.id ?? "n-gate")}
                    >
                      ✎ 填写修改意见
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger studio-btn-sm"
                      disabled={submittingApproval}
                      onClick={() => void handleGateDecision("reject")}
                    >
                      拒绝并停止
                    </button>
                  </div>
                </>
              ) : observedRun.loopTriggered || observedRun.status === "fixing" ? (
                <>
                  <span className="studio-runtime-banner-copy">
                    <strong>
                      🔁 待修复 {currentIssueSummary.actionable || latestObservedReview?.issues.length || 0} 项
                      {latestObservedReview ? ` · 第 ${latestObservedReview.round} 轮审测` : ""}
                    </strong>
                    {currentIssueSummary.total > 0
                      ? `${issueOwnerSummary || "责任方待确认"} · 问题单已置顶，定向返工正在进行`
                      : "只读审测触发回跳，正在派发定向返工修复"}
                  </span>
                  <button
                    type="button"
                    className="btn btn-subtle studio-btn-sm"
                    onClick={() => openRuntimeView(observedReviewNodeId, "output", "issues")}
                  >
                    查看审测问题单
                  </button>
                </>
              ) : observedRun.status === "completed" ? (
                <>
                  <span>
                    <strong>✅ 闭环交付完成：</strong>
                    全流程审测通过
                    {observedRun.checkpointIds.length > 0
                      ? ` · 已留存检查点 ${observedRun.checkpointIds
                          .slice(0, 3)
                          .map((id) => id.slice(0, 8))
                          .join(" / ")}`
                      : ""}
                  </span>
                  <button
                    type="button"
                    className="btn btn-subtle studio-btn-sm"
                    onClick={() => focusCanvasNode("n-done")}
                  >
                    查看终审交付
                  </button>
                </>
              ) : isInterruptedRecovery ? (
                <>
                  <WorkflowRecoveryPanel
                    run={observedRun}
                    compact
                    recovering={recoveringRun}
                    onRecover={() => void handleRecoverRun()}
                  />
                  <button type="button" className="btn btn-subtle studio-btn-sm" onClick={handleJumpToRightDiff}>
                    核对变更
                  </button>
                </>
              ) : observedRun.haltReason === "user_rejected" ? (
                <span><strong>已拒绝规划</strong> · {observedRun.errorMessage || "本次运行已停止，未进入实现阶段"}</span>
              ) : observedRun.status === "cancelled" ? (
                <>
                  <span>
                    <strong>{observedRun.errorMessage || "流水线已取消"}</strong>
                    {" · 已完成 "}{observedRun.stages.filter((stage) => stage.status === "completed").length} 个阶段
                    {observedRun.currentPhase !== "cancelled" &&
                      ` · 中断前：${resolveWorkflowCurrentPhaseLabel(observedRun.currentPhase)}`}
                    {observedRun.stages.filter((stage) => stage.status === "cancelled").map((stage) =>
                      <span key={stage.id}> · {observedRun.graphSnapshot?.nodes.find(node => node.id === stage.nodeId)?.title
                        ?? { planner: "规划", frontend: "前端", backend: "后端", reviewer: "审测" }[stage.role]}未完成</span>)}
                    {observedRun.specMd && " · 已保存规格书"}
                    {observedRun.tasksMd && " · 已保存任务拆解"}
                    {observedRun.checkpointIds.length > 0 && ` · 最新检查点 ${observedRun.checkpointIds.at(-1)?.slice(0, 8)}`}
                    <br />{observedRun.currentPhase === "awaiting_approval"
                      ? "原审批已失效。请重新启动任务，核对规划后再批准实现。"
                      : "请先核对实际文件和检查点，再选择节点重跑。已执行的操作不会自动重放。"}
                  </span>
                  <button type="button" className="btn btn-subtle studio-btn-sm" onClick={handleJumpToRightDiff}>
                    核对变更
                  </button>
                </>
              ) : observedRun.status === "halted" || observedRun.status === "failed" ? (
                <>
                  <span>
                    <strong>{retriedAfterHalt ? "⏸ 流水线已暂停：" : "⚠ 流水线已停止："}</strong>
                    {retriedAfterHalt
                      ? "最近阶段已重跑完成，可继续重跑其他阶段，或从失败处继续流水线"
                      : haltText || observedRun.errorMessage || "已暂停（可重跑单个阶段后继续）"}
                  </span>
                  {(observedRun.specMd || observedRun.mode === "review_only") &&
                    observedRun.haltReason !== "model_route_changed" && (
                    <>
                      <button
                        type="button"
                        className="btn btn-accent studio-btn-sm"
                        disabled={continuingRun}
                        onClick={() => void handleContinueRun()}
                      >
                        {continuingRun ? "继续运行中…" : "▶ 继续流水线（审测→返工→交付）"}
                      </button>
                    </>
                  )}
                </>
              ) : (
                <>
                  <span>
                    <strong>⚡ 实时流转中：</strong>
                    {resolveWorkflowCurrentPhaseLabel(
                      observedRun.currentPhase,
                      observedRun.status
                    )}
                    （第 {observedRun.round} 轮）
                  </span>
                  <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
                    阶段数 {observedRun.stages.length}
                  </span>
                </>
              )}
            </div>
          )}

          {/* 运行态工具权限待审批处理条（承接流水线 Worker L2/L3 审批，防止后端死等超时） */}
          {studioMode === "runtime" && studioPendingApprovals.length > 0 && (
            <div className="studio-runtime-approvals-bar" role="region" aria-label="流水线待处理风险审批">
              <div className="studio-runtime-approvals-head">
                <span>
                  🛡️ 等待确认（{studioPendingApprovals.length} 项）· 批准后受阻节点将继续执行
                </span>
              </div>
              <div className="studio-runtime-approvals-list">
                {studioPendingApprovals.map((appr) => {
                  const busy = Boolean(resolvingApprovalIds[appr.approvalId]);
                  return (
                    <div key={appr.approvalId} className="studio-runtime-approval-item">
                      <div className="studio-runtime-approval-main">
                        <div className="studio-runtime-approval-title">
                          <span className="risk-pill">{appr.riskLevel}</span>
                          <strong>{appr.title || "操作风险审批"}</strong>
                          <code>{appr.toolName}</code>
                        </div>
                        {appr.detail && (
                          <div className="studio-runtime-approval-detail">{appr.detail}</div>
                        )}
                        <ApprovalApplicants applicants={appr.applicants} />
                        {appr.guardrailReason && (
                          <div className="studio-runtime-approval-guardrail">
                            🛡 安全护栏：{appr.guardrailReason}
                          </div>
                        )}
                        {appr.commandOrPath && (
                          <div
                            className="studio-runtime-approval-cmd"
                            title={appr.commandOrPath}
                            style={{ whiteSpace: "pre-wrap", overflow: "visible", textOverflow: "clip", wordBreak: "break-all" }}
                          >
                            {appr.commandOrPath}
                          </div>
                        )}
                      </div>
                      <div
                        className="studio-runtime-approval-actions"
                        style={{ flexWrap: "wrap", justifyContent: "flex-end", flexShrink: 1 }}
                      >
                        <button
                          type="button"
                          className="btn btn-accent studio-btn-sm"
                          disabled={busy}
                          onClick={() => void resolveApproval(appr.approvalId, "allow_once")}
                        >
                          {approvalButtonLabel("allow_once", appr.applicants)}
                        </button>
                        {canAllowSessionForApproval(appr) && (
                          <button
                            type="button"
                            className="btn btn-subtle studio-btn-sm"
                            disabled={busy}
                            onClick={() => void resolveApproval(appr.approvalId, "allow_session")}
                          >
                            {approvalButtonLabel("allow_session", appr.applicants, {
                              sessionGrantLabel: resolveSessionGrantLabel(appr),
                            })}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-danger studio-btn-sm"
                          disabled={busy}
                          onClick={() => void resolveApproval(appr.approvalId, "reject")}
                        >
                          {approvalButtonLabel("reject", appr.applicants)}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <GraphCanvas
            mode={studioMode}
            nodes={displayGraph.nodes}
            edges={displayGraph.edges}
            harnesses={harnesses}
            selected={selected}
            onSelect={handleSelect}
            runtimeProjection={runtimeProjection}
            activeRun={observedRun}
            submittingApproval={submittingApproval}
            onGateDecision={(decision, feedback) => void handleGateDecision(decision, feedback)}
            onMoveNode={handleMoveNode}
            onConnectNodes={DISPLAY_ONLY_GRAPH_EDITABLE ? handleConnectNodes : undefined}
            onAutoLayout={handleAutoLayout}
            onToast={pushToast}
            focusNodeSignal={focusNodeSignal}
          />

          {/* 底部活跃 Agent 监控停靠条（运行态下按 需人工 > 运行中 > 问题 > 完成 排序） */}
          {studioMode === "runtime" && (
            <MonitorDock open={monitorOpen} onToggle={() => setMonitorOpen(v => !v)}>
              {monitorOpen && runtimeProjection.sortedMonitorNodes.map(({ node, visual }) => {
                const isWaitingApproval = Boolean(visual.waitingApproval);
                const dotColor =
                  visual.status === "waiting" || isWaitingApproval
                    ? "var(--amber)"
                    : visual.status === "running"
                      ? "var(--accent)"
                      : visual.status === "failed"
                        ? "var(--red)"
                        : visual.status === "done"
                          ? "var(--green)"
                          : "var(--text-muted)";
                const isSel = selected?.kind === "node" && selected.id === node.id;
                const metaLabel =
                  visual.status === "running" &&
                  typeof visual.liveStepCount === "number" &&
                  visual.liveStepCount > 0
                    ? `${visual.liveStepCount}步 · ${visual.durationText || "运行中"}`
                    : visual.queued
                      ? "已排队"
                      : visual.durationText || ({ idle: "待命", done: "已完成", failed: "失败", running: "运行中", waiting: "等待审批", rejected: "已拒绝", cancelled: "已取消" }[visual.status]);
                const showActivity =
                  Boolean(visual.subtitle) &&
                  (visual.status === "running" ||
                    visual.status === "waiting" ||
                    visual.status === "failed" ||
                    isWaitingApproval);
                return (
                  <button
                    key={node.id}
                    type="button"
                    className={`studio-monitor-chip ${isSel ? "selected" : ""} ${isWaitingApproval ? "waiting-approval" : ""}`}
                    title={visual.liveDetailTitle || visual.subtitle || node.title}
                    onClick={() => focusCanvasNode(node.id)}
                  >
                    <span className="dot" style={{ background: dotColor }} />
                    <strong>
                      <WorkflowIcon role={node.role} /> {node.title}
                    </strong>
                    {showActivity && (
                      <span className="studio-monitor-chip-activity">{visual.subtitle}</span>
                    )}
                    <span className="studio-monitor-chip-meta">{metaLabel}</span>
                  </button>
                );
              })}
            </MonitorDock>
          )}
        </section>

        {/* 右侧属性检查器 & 运行观测抽屉 */}
        <NodeInspectorDrawer
          routed={!!displayGraph.execution}
          mode={studioMode}
          nodes={displayGraph.nodes}
          edges={displayGraph.edges}
          harnesses={harnesses}
          models={models}
          selected={selected}
          runtimeProjection={runtimeProjection}
          activeRun={observedRun}
          sessionRuns={sessionWorkflows}
          onSelectRun={setSelectedRunId}
          onRecoverRun={() => void handleRecoverRun()}
          recoveringRun={recoveringRun}
          checkpoints={checkpoints}
          submittingApproval={submittingApproval}
          revertingCheckpointId={revertingCheckpointId}
          onGateDecision={(decision, feedback) => void handleGateDecision(decision, feedback)}
          onRevertCheckpoint={(cpId, filePath) => void handleRevertCheckpoint(cpId, filePath)}
          onJumpToRightDiff={handleJumpToRightDiff}
          onUpdateNode={handleUpdateNode}
          onSaveNodeConfig={(nodeId, patch) => void handleSaveNodeConfig(nodeId, patch)}
          onDeleteNode={handleDeleteNode}
          onUpdateEdge={handleUpdateEdge}
          onDeleteEdge={handleDeleteEdge}
          onRetryStage={(role, override) => void handleRetryStage(role, override)}
          retryingStage={retryingStage}
          viewRequest={runtimeViewRequest}
          onInspectNodeOutput={(nodeId) =>
            openRuntimeView(nodeId ?? observedReviewNodeId, "output", "issues")
          }
          onClose={() => setInspectorOpen(false)}
        />
      </div>

      {rulesOpen && <ExecutionRules graph={draftGraph} profile={orchestrationProfile} busy={savingGraph}
        onSave={persistDraftGraph} onClose={() => setRulesOpen(false)} />}
      {/* 新建自定义编排副本弹窗 */}
      {cloneModalOpen && (
        <div className="modal-backdrop" onClick={() => setCloneModalOpen(false)}>
          <form
            className="dialog-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateCloneSubmit}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>新建自定义编排拓扑副本</strong>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭"
                title="关闭"
                onClick={() => setCloneModalOpen(false)}
              >
                ✕
              </button>
            </div>
            <div className="form-grid">
              <label className="form-field">
                <span className="form-label">副本名称</span>
                <input
                  className="form-input"
                  value={cloneNameInput}
                  onChange={(e) => setCloneNameInput(e.target.value)}
                  placeholder="例如：全栈严格双审版"
                  required
                  maxLength={120}
                />
              </label>
              <label className="form-field">
                <span className="form-label">说明描述（可选）</span>
                <input
                  className="form-input"
                  value={cloneDescInput}
                  onChange={(e) => setCloneDescInput(e.target.value)}
                  placeholder="说明适用场景或角色搭配"
                  maxLength={500}
                />
              </label>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => setCloneModalOpen(false)}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-accent"
                disabled={cloning || !cloneNameInput.trim()}
              >
                {cloning ? "创建中…" : "创建并激活副本"}
              </button>
            </div>
          </form>
        </div>
      )}

      {deleteTarget && (
        <ConfirmDialog title="删除编排副本？" tone="danger" confirmLabel="删除副本" busy={deleting}
          description={`将删除「${deleteTarget.name}」及其节点和角色配置。历史运行不受影响。关闭恢复提示或离开画布前，可恢复最近一次删除的配置为新副本。`}
          detail={deleteTarget.id === workflowGraphsState.activeGraphId
            ? "删除后将激活「统一实现」，并同步该模板的角色配置。" : "当前激活的编排和角色配置保持不变。"}
          onCancel={() => setDeleteTarget(null)} onConfirm={() => void handleDeleteCustomGraph()} />
      )}

      {/* 运行态快捷启动闭环任务弹窗 */}
      {quickStartOpen && (
        <div className="modal-backdrop" onClick={() => setQuickStartOpen(false)}>
          <form
            className="dialog-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleQuickStartWorkflow}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>
                {isStreaming || hasActiveWorkflow || messageQueue?.items.length
                  ? "⚡ 将多 Agent 编排加入队列"
                  : "⚡ 启动多 Agent 闭环编排流水线"}
              </strong>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭"
                title="关闭"
                onClick={() => setQuickStartOpen(false)}
              >
                ✕
              </button>
            </div>
            <div className="form-grid">
              <label className="form-field">
                <span className="form-label">执行模式</span>
                <Select
                  className="form-select"
                  value={quickMode}
                  disabled={startingRun}
                  onChange={(e) => { setMissingRoles([]); setQuickMode(e.target.value as WorkflowRunMode); }}
                >
                  {WORKFLOW_MODE_OPTIONS.map((opt) => (
                    <Select.Option key={opt.id} value={opt.id}>
                      {opt.label} — {opt.description}
                    </Select.Option>
                  ))}
                </Select>
              </label>
              <label className="form-field">
                <span className="form-label">任务需求描述</span>
                <textarea
                  className="form-textarea"
                  rows={4}
                  value={quickPrompt}
                  onChange={(e) => setQuickPrompt(e.target.value)}
                  placeholder="输入要协同完成的需求目标，将按当前激活编排图推进执行…"
                  required
                />
              </label>
            </div>
            {missingRoles.length > 0 && (
              <section className="studio-start-errors" role="alert">
                <strong>以下角色暂时无法启动</strong>
                {missingRoles.map(item => (
                  <div key={item.role}>
                    <b>{orchestrationRoleMeta(item.role, orchestrationImplementationMode(orchestrationProfile)).label} · {item.name || item.harnessId}</b>
                    <span>{item.reason}</span>
                  </div>
                ))}
                <button type="button" className="btn btn-subtle" onClick={() => openSettings("orchestration")}>调整角色配置</button>
                <button type="button" className="btn btn-subtle" onClick={() => openSettings("harnesses")}>检查 Agent 引擎</button>
              </section>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => setQuickStartOpen(false)}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-accent"
                disabled={startingRun || !quickPrompt.trim()}
              >
                {startingRun
                  ? "提交中…"
                  : isStreaming || hasActiveWorkflow || messageQueue?.items.length
                    ? "加入队列"
                    : "▶ 立即启动"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 40901 Checkpoint 强制覆盖回滚确认弹窗 */}
      {conflictPrompt && (
        <div className="modal-backdrop" onClick={() => {
          if (revertingCheckpointId === null) setConflictPrompt(null);
        }}>
          <div className="dialog-card conflict-dialog" role="dialog" aria-modal="true"
            aria-labelledby="studio-file-conflict-title" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong id="studio-file-conflict-title" style={{ color: "var(--amber)" }}>
                ⚠ 检测到文件外部修改冲突 (40901)
              </strong>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭"
                title="关闭"
                disabled={revertingCheckpointId !== null}
                onClick={() => setConflictPrompt(null)}
              >
                ✕
              </button>
            </div>
            <div className="conflict-dialog-copy">
              <p>{conflictPrompt.message}</p>
              {conflictPrompt.filePath && (
                <p style={{ marginTop: 6, fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-detail)" }}>
                  目标文件：{conflictPrompt.filePath}
                </p>
              )}
            </div>
            {conflictPrompt.preview?.files.length
              ? <FileConflictCompare preview={conflictPrompt.preview} />
              : <div className="conflict-preview-unavailable" role="alert">
                没有取得可比较的新内容，本次先阻止强制覆盖。请关闭后重试；文件仍保持原样。
              </div>}
            <p className="conflict-destructive-note">
              确认后将用上方待写入内容覆盖当前文件，手工编辑会丢失。
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="btn btn-subtle"
                disabled={revertingCheckpointId !== null}
                onClick={() => setConflictPrompt(null)}
              >
                取消回滚
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={revertingCheckpointId !== null || !conflictPrompt.preview?.files.length}
                onClick={() => void handleConfirmForceCheckpoint()}
              >
                {revertingCheckpointId !== null ? "正在写入…" : "确认强制覆盖回滚"}
              </button>
            </div>
          </div>
        </div>
      )}
      {dagStudioOpen && (
        <DagStudioOverlay
          sessionId={activeSession?.id}
          initialRunId={dagStudioTarget?.runId}
          initialNodeId={dagStudioTarget?.nodeId}
          initialRequestId={dagStudioTarget?.requestId}
          onClose={closeDagStudio}
          onOpenSettings={(tab) => {
            closeDagStudio();
            openSettings(tab);
          }}
        />
      )}
    </div>
  );
};
