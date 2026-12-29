import { Select } from "../ui/Select";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle, ArrowLeft, Boxes, CheckCircle2, ChevronRight, FolderOpen,
  Focus, Maximize2, Minus, PanelLeftClose, PanelRightClose, PanelRightOpen, Play, Plus, RefreshCw, Save,
  Settings2, StopCircle, Trash2, Unlink2, Users, Workflow, X,
} from "lucide-react";
import type {
  DagModule, DagNode, DagRolePreset, DagTriggerMode, DagWorkflow, DagWorkflowRecord, DagWorkflowRun,
} from "../../../../src/shared/workflow-dag";
import { dagEdgePath, validateDagStructure as validateDag } from "../../../../common/workflow-dag";
import { apiClient } from "../../api/client";
import {
  DAG_NODE_HEIGHT,
  DAG_NODE_WIDTH,
  DAG_PORT_OFFSET_Y,
  buildDagConnectorGeometry,
  calculateDagFit,
  computeDagMinimapProjection,
  computeDagZoomAroundPoint,
  dagMinimapPointToPan,
  findDagNodePosition,
  findSnapConnectionTarget,
  getDagNodeBounds,
  getDagPortPosition,
  isDagContentOverflowing,
} from "../../utils/dagGeometry";
import { ConfirmDialog } from "../ConfirmDialog";
import { UnifiedModelPicker } from "../UnifiedModelPicker";
import { useWorkbench } from "../../stores/workbench";
import type { PublicAgentModelConnection } from "../../types/contract";
import {
  formatWorkflowFailureBanner,
  formatWorkflowRouteBadge,
  type UnifiedModelSelection,
} from "../../utils/unifiedModelSelection";
import { confirmAction, promptInput } from "../../utils/appDialog";
import { registerDagStudioLeaveHandler } from "../../utils/dagStudioNavigation";
import { isWorkbenchVisible } from "../../stores/workbenchVisibility";
import "../../styles/dag-studio.css";

type Props = {
  sessionId?: string;
  initialRunId?: string;
  initialNodeId?: string;
  initialRequestId?: number;
  onClose: () => void;
  onRunStarted?: () => void;
  onOpenSettings?: (tab: "models" | "harnesses") => void;
};
type CloseDestination = {
  kind: "close";
  afterClose?: () => void;
  afterCancel?: () => void;
};
type Destination = "close" | CloseDestination | "blank" | DagWorkflowRecord;

const isCloseDestination = (target: Destination): target is "close" | CloseDestination =>
  target === "close" || (typeof target === "object" && "kind" in target && target.kind === "close");

const BUILTIN_TEMPLATE_IDS = new Set(["analysis", "cross-review", "product-team"]);
const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const validationIssueKey = (issue: ReturnType<typeof validateDag>["issues"][number]) =>
  [issue.code, issue.nodeId ?? "", issue.edgeId ?? "", issue.ruleId ?? "", issue.message].join("|");
const noticeIsError = (notice: string) => /请|不能|无法|失败|错误|未通过|已存在|需要/.test(notice);
const ACCESS_EXPLANATIONS: Record<DagNode["access"], string> = {
  read_only: "只读取任务和上游材料，输出方案、说明或审查意见，不修改工作区文件。",
  serial_write: "在主工作区直接修改文件。与其他写入节点处在同一路径时，必须用连线明确先后顺序。",
  worktree_write: "在独立 Git Worktree 中修改文件，完成后必须连接到合并节点，多个隔离写入可以并行。",
  control: "控制节点本身不调用模型，用于人工确认或显式合并。",
};
const OUTPUT_EXPLANATIONS: Record<DagNode["outputMode"], string> = {
  text: "输出普通文本或结构化结果，并沿下游连线传递。",
  assignments: "输出结构化任务单，只能给预先声明的下游 Agent 分配任务和验收标准。",
  review: "输出通过或返工决定。返工只能按预设规则退回指定上游，并受次数上限约束。",
};
const TRIGGER_EXPLANATIONS: Record<DagTriggerMode, string> = {
  manual: "手动：只有你在画布或聊天中确认启动时运行。",
  recommend: "推荐：输入匹配时先给候选，等你确认后才创建运行。",
  auto: "自动：工作区、包含词组和排除词都匹配时自动启动，并记录触发原因。",
};

const NODE_STATUS_LABELS: Record<string, string> = {
  idle: "未开始",
  waiting: "等待上游",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  blocked: "已阻塞",
  cancelled: "已取消",
  awaiting_approval: "等待人工确认",
  skipped: "已跳过",
};

const RUN_STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  awaiting_approval: "等待人工确认",
  completed: "已完成",
  failed: "失败",
  blocked: "已阻塞",
  cancelled: "已取消",
};

type ConnectingState = {
  sourceNodeId: string;
  side: "out" | "in";
  mode: "drag" | "click";
  cursor: { x: number; y: number };
  targetNodeId: string | null;
};

type CanvasGesture =
  | {
      kind: "pan";
      pointerId: number;
      startX: number;
      startY: number;
      originPanX: number;
      originPanY: number;
      moved: boolean;
    }
  | {
      kind: "node";
      pointerId: number;
      nodeId: string;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      moved: boolean;
    }
  | {
      kind: "connect-drag";
      pointerId: number;
      sourceNodeId: string;
      side: "out" | "in";
      startX: number;
      startY: number;
      moved: boolean;
    };

type RunPanGesture = {
  pointerId: number;
  startX: number;
  startY: number;
  originLeft: number;
  originTop: number;
};

type DragItemPayload =
  | { kind: "role"; roleId: string }
  | { kind: "module"; moduleId: string };

const DAG_DRAG_MIME = "application/x-creaone-dag-item";
const DAG_OVERVIEW_ZOOM_THRESHOLD = 0.72;
const DAG_STAGE_OFFSET = { x: 40, y: 34 };
const DRAG_ACTIVATION_PX = 4;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function connectorGeometry(from: DagNode, to: DagNode) {
  return buildDagConnectorGeometry(
    from.x + DAG_NODE_WIDTH,
    from.y + DAG_PORT_OFFSET_Y,
    to.x,
    to.y + DAG_PORT_OFFSET_Y,
  );
}

function connectorPath(from: DagNode, to: DagNode): string {
  return connectorGeometry(from, to).path;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
}

function layoutOverlappingNodes(nodes: DagNode[], edges: DagWorkflow["edges"]): DagNode[] {
  const occupied = new Set<string>();
  const hasOverlap = nodes.some(node => {
    const key = `${node.x}:${node.y}`;
    if (occupied.has(key)) return true;
    occupied.add(key);
    return false;
  });
  if (!hasOverlap) return nodes;

  const levels = new Map(nodes.map(node => [node.id, 0]));
  const incoming = new Map(nodes.map(node => [node.id, 0]));
  const outgoing = new Map<string, string[]>(nodes.map(node => [node.id, []]));
  for (const edge of edges) {
    if (!incoming.has(edge.to) || !outgoing.has(edge.from)) continue;
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)!.push(edge.to);
  }
  const queue = nodes.filter(node => incoming.get(node.id) === 0).map(node => node.id);
  const visited = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    for (const target of outgoing.get(id) ?? []) {
      levels.set(target, Math.max(levels.get(target) ?? 0, (levels.get(id) ?? 0) + 1));
      incoming.set(target, (incoming.get(target) ?? 1) - 1);
      if (incoming.get(target) === 0) queue.push(target);
    }
  }
  const slots = new Map<number, number>();
  return nodes.map((node, index) => {
    const level = levels.get(node.id) ?? index;
    const slot = slots.get(level) ?? 0;
    slots.set(level, slot + 1);
    return { ...node, x: 40 + level * 236, y: 48 + slot * 128 };
  });
}

const DagField: React.FC<{
  label: string;
  hint?: string;
  wide?: boolean;
  children: React.ReactNode;
}> = ({ label, hint, wide, children }) => (
  <label className={`dag-field ${wide ? "is-wide" : ""}`}>
    <span className="dag-field-label">
      <span>{label}</span>
      {hint && <small>{hint}</small>}
    </span>
    {children}
  </label>
);

const blankWorkflow = (): DagWorkflow => ({
  engine: "dag-v1",
  name: "未命名自由流程",
  description: "",
  globalPrompt: "",
  trigger: { mode: "recommend", useWhen: "", examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [] },
  nodes: [{
    id: newId("agent"), kind: "agent", title: "执行节点", modulePrompt: "", prompt: "完成分配给你的任务，并给出明确结果。",
    harnessId: "creaone-native", modelId: "", modelSource: "inherit", access: "read_only", outputMode: "text",
    outputFormat: "", assignmentTargets: [], approvalMessage: "", x: 80, y: 120,
  }],
  edges: [], reworkRules: [], requiredActions: [],
  execution: { maxConcurrency: 4, requireIsolationForParallelWrites: true },
});

function cloneWorkflow(workflow: DagWorkflow): DagWorkflow {
  return structuredClone(workflow);
}

function remapModule(
  module: DagModule,
  index: number,
  offset: { x: number; y: number },
): { nodes: DagNode[]; edges: DagWorkflow["edges"]; rules: DagWorkflow["reworkRules"] } {
  const prefix = `${module.moduleId}-${index}-`;
  const map = new Map(module.nodes.map(node => [node.id, prefix + node.id]));
  const nodes = module.nodes.map(node => ({
    ...structuredClone(node), id: map.get(node.id)!,
    assignmentTargets: node.assignmentTargets.flatMap(id => map.get(id) ? [map.get(id)!] : []),
    modulePrompt: [module.modulePrompt, node.modulePrompt].filter(Boolean).join("\n\n"),
    x: node.x + offset.x, y: node.y + offset.y,
  }));
  const edges = module.edges.map(edge => ({ ...edge, id: prefix + edge.id, from: map.get(edge.from)!, to: map.get(edge.to)! }));
  const rules = module.reworkRules.flatMap(rule => {
    const from = map.get(rule.from), to = map.get(rule.to);
    return from && to ? [{ ...rule, id: prefix + rule.id, from, to }] : [];
  });
  return { nodes, edges, rules };
}

export const DagStudioOverlay: React.FC<Props> = ({
  sessionId, initialRunId, initialNodeId, initialRequestId, onClose, onRunStarted, onOpenSettings,
}) => {
  const { harnesses, models } = useWorkbench();
  const [agentModelConnections, setAgentModelConnections] = useState<PublicAgentModelConnection[]>([]);
  useEffect(() => {
    void apiClient.listAgentModelConnections().then(setAgentModelConnections).catch(() => {});
  }, []);
  const [dagRetrySelection, setDagRetrySelection] = useState<UnifiedModelSelection | null>(null);
  const [templates, setTemplates] = useState<DagWorkflowRecord[]>([]);
  const [roles, setRoles] = useState<DagRolePreset[]>([]);
  const [modules, setModules] = useState<DagModule[]>([]);
  const [record, setRecord] = useState<DagWorkflowRecord | null>(null);
  const [workflow, setWorkflowState] = useState<DagWorkflow>(() => blankWorkflow());
  const workflowRef = useRef(workflow);
  // 同步登记编辑，避免保存回调早于 React 提交渲染时读取到过期草稿。
  const setWorkflow = useCallback((update: React.SetStateAction<DagWorkflow>) => {
    const next = typeof update === "function" ? update(workflowRef.current) : update;
    workflowRef.current = next;
    setWorkflowState(next);
  }, []);
  const [baseline, setBaselineState] = useState(() => JSON.stringify(workflow));
  const baselineRef = useRef(baseline);
  const setBaseline = useCallback((next: string) => {
    baselineRef.current = next;
    setBaselineState(next);
  }, []);
  const isDirtyNow = useCallback(() => JSON.stringify(workflowRef.current) !== baselineRef.current, []);
  const dirty = useMemo(() => JSON.stringify(workflow) !== baseline, [workflow, baseline]);
  const [pending, setPending] = useState<Destination | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>(workflow.nodes[0]?.id);
  const [runs, setRuns] = useState<DagWorkflowRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>(initialRunId);
  const [recovery, setRecovery] = useState<Awaited<ReturnType<typeof apiClient.getDagRecovery>>>();
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof apiClient.previewDagTemplate>>>();
  const [previewBusy, setPreviewBusy] = useState(false);
  const [evidence, setEvidence] = useState<Awaited<ReturnType<typeof apiClient.getDagEvidence>>>();
  const [evidenceBusy, setEvidenceBusy] = useState(false);
  const [task, setTask] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<"design" | "run">(initialRunId ? "run" : "design");
  const [editRole, setEditRole] = useState<DagRolePreset | null>(null);
  const [moduleName, setModuleName] = useState("");
  const [moduleDescription, setModuleDescription] = useState("");
  const [modulePrompt, setModulePrompt] = useState("");
  const [moduleNodeIds, setModuleNodeIds] = useState<Set<string>>(() => new Set());
  const [inspectedRoleId, setInspectedRoleId] = useState<string>();
  const [inspectedModuleId, setInspectedModuleId] = useState<string>();
  const [edgeFrom, setEdgeFrom] = useState("");
  const [edgeTo, setEdgeTo] = useState("");
  const [selectedEdgeId, setSelectedEdgeId] = useState<string>();
  const [highlightedEdgeIds, setHighlightedEdgeIds] = useState<Set<string>>(() => new Set());
  const [showValidationDetails, setShowValidationDetails] = useState(false);
  const [templateToDelete, setTemplateToDelete] = useState<DagWorkflowRecord | null>(null);
  const [deletingTemplate, setDeletingTemplate] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [canvasPanning, setCanvasPanning] = useState(false);
  const [runCanvasPanning, setRunCanvasPanning] = useState(false);
  const [spacePanMode, setSpacePanMode] = useState(false);
  const [connecting, setConnecting] = useState<ConnectingState | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [canvasDropActive, setCanvasDropActive] = useState(false);
  const [libraryTab, setLibraryTab] = useState<"templates" | "roles" | "modules">("templates");
  const [libraryCollapsed, setLibraryCollapsed] = useState(() => (
    typeof window !== "undefined" && window.matchMedia("(max-width: 900px)").matches
  ));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const minimapDragRef = useRef<number | null>(null);
  const [selectedRunNodeId, setSelectedRunNodeId] = useState<string>();
  const [inspectorOpen, setInspectorOpen] = useState(() => (
    typeof window === "undefined" || !window.matchMedia("(max-width: 900px)").matches
  ));
  const canvasViewportRef = useRef<HTMLDivElement>(null);
  const autoFitCanvas = useRef(true);
  const canvasSurfaceRef = useRef<HTMLDivElement>(null);
  const runCanvasViewportRef = useRef<HTMLDivElement>(null);
  const libraryScrollRef = useRef<HTMLDivElement>(null);
  const dragMovedRef = useRef(false);
  const dragMovedTimerRef = useRef<number | null>(null);
  const gestureRef = useRef<CanvasGesture | null>(null);
  const runPanRef = useRef<RunPanGesture | null>(null);
  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const connectingRef = useRef(connecting);
  connectingRef.current = connecting;
  const lastApprovalAttentionRef = useRef("");
  const previewRequestRef = useRef(0);
  const validation = useMemo(() => validateDag(workflow), [workflow]);
  const selectedNode = workflow.nodes.find(node => node.id === selectedNodeId);
  const selectedEdge = workflow.edges.find(edge => edge.id === selectedEdgeId);
  const selectedEdgeFrom = selectedEdge ? workflow.nodes.find(node => node.id === selectedEdge.from) : undefined;
  const selectedEdgeTo = selectedEdge ? workflow.nodes.find(node => node.id === selectedEdge.to) : undefined;
  const inspectedRole = roles.find(role => role.roleId === inspectedRoleId);
  const inspectedModule = modules.find(module => module.moduleId === inspectedModuleId);
  const selectedRole = selectedNode?.roleRef
    ? roles.find(role => role.roleId === selectedNode.roleRef?.roleId)
    : undefined;
  const selectedRun = runs.find(run => run.id === selectedRunId);
  const selectedRunNode = selectedRun?.workflow.nodes.find(node => node.id === selectedRunNodeId);
  const awaitingApprovalNodes = selectedRun
    ? selectedRun.workflow.nodes.filter(node => selectedRun.state.nodes[node.id]?.status === "awaiting_approval")
    : [];
  const approvalAttentionKey = selectedRun && awaitingApprovalNodes.length
    ? `${selectedRun.id}:${awaitingApprovalNodes.map(node => node.id).join(",")}`
    : "";

  useEffect(() => {
    previewRequestRef.current += 1;
    setPreview(undefined);
    setPreviewBusy(false);
  }, [workflow, task, sessionId]);

  const refreshRuns = useCallback(async () => {
    if (!sessionId) return;
    const next = await apiClient.listDagRuns(sessionId);
    setRuns(next);
    setSelectedRunId(current => current && next.some(run => run.id === current) ? current : next[0]?.id);
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([apiClient.listDagTemplates(), apiClient.listDagRoles(), apiClient.listDagModules(), sessionId ? apiClient.listDagRuns(sessionId) : []])
      .then(([nextTemplates, nextRoles, nextModules, nextRuns]) => {
        if (cancelled) return;
        setTemplates(nextTemplates); setRoles(nextRoles); setModules(nextModules); setRuns(nextRuns);
        setSelectedRunId(current =>
          current && nextRuns.some(run => run.id === current) ? current : nextRuns[0]?.id);
      }).catch(error => setNotice(message(error)));
    return () => { cancelled = true; };
  }, [sessionId]);

  useEffect(() => {
    if (!initialRunId) return;
    setSelectedRunId(initialRunId);
    setTab("run");
  }, [initialRunId, initialRequestId]);

  const hasActiveDagRun = useMemo(
    () => runs.some(run => run.status === "running" || run.status === "queued"),
    [runs],
  );
  useEffect(() => {
    if (tab !== "run" || !sessionId || !hasActiveDagRun) return;
    let inFlight = false;
    let cancelled = false;
    const tick = () => {
      if (cancelled || inFlight || !isWorkbenchVisible()) return;
      inFlight = true;
      void refreshRuns().catch(() => {}).finally(() => { inFlight = false; });
    };
    const timer = window.setInterval(tick, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [hasActiveDagRun, refreshRuns, sessionId, tab]);

  useEffect(() => {
    const appRoot = document.getElementById("root");
    if (!appRoot) return;
    const wasInert = appRoot.hasAttribute("inert");
    const previousAriaHidden = appRoot.getAttribute("aria-hidden");
    appRoot.setAttribute("inert", "");
    appRoot.setAttribute("aria-hidden", "true");
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(".dag-studio")?.focus());
    return () => {
      if (!wasInert) appRoot.removeAttribute("inert");
      if (previousAriaHidden === null) appRoot.removeAttribute("aria-hidden");
      else appRoot.setAttribute("aria-hidden", previousAriaHidden);
    };
  }, []);

  useEffect(() => {
    setDagRetrySelection(null);
    if (!selectedRun) {
      setSelectedRunNodeId(undefined);
      return;
    }
    setSelectedRunNodeId(current => {
      if (current && selectedRun.workflow.nodes.some(node => node.id === current)) return current;
      if (initialNodeId && selectedRun.workflow.nodes.some(node => node.id === initialNodeId)) return initialNodeId;
      return selectedRun.workflow.nodes.find(node => selectedRun.state.nodes[node.id]?.status === "awaiting_approval")?.id
        ?? selectedRun.workflow.nodes.find(node => selectedRun.state.nodes[node.id]?.status === "running")?.id
        ?? selectedRun.workflow.nodes.find(node => selectedRun.state.nodes[node.id]?.status === "blocked")?.id
        ?? selectedRun.workflow.nodes[0]?.id;
    });
    setEvidence(undefined);
  }, [selectedRun?.id, initialNodeId]);

  useEffect(() => {
    if (!initialNodeId || !selectedRun?.workflow.nodes.some(node => node.id === initialNodeId)) return;
    setSelectedRunNodeId(initialNodeId);
  }, [initialNodeId, initialRequestId, selectedRun?.id]);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 900px)");
    const syncViewport = () => {
      setInspectorOpen(!media.matches);
      setLibraryCollapsed(media.matches);
    };
    syncViewport();
    media.addEventListener("change", syncViewport);
    return () => media.removeEventListener("change", syncViewport);
  }, []);

  useEffect(() => {
    if (tab !== "run") return;
    if (!approvalAttentionKey) {
      lastApprovalAttentionRef.current = "";
      return;
    }
    if (lastApprovalAttentionRef.current === approvalAttentionKey) return;
    lastApprovalAttentionRef.current = approvalAttentionKey;
    // 显式跳转优先：目标节点或当前已选中节点仍在待审批列表内时，不得覆盖为首个待审批节点。
    setSelectedRunNodeId(current => {
      if (initialNodeId && awaitingApprovalNodes.some(node => node.id === initialNodeId)) return initialNodeId;
      if (current && awaitingApprovalNodes.some(node => node.id === current)) return current;
      return awaitingApprovalNodes[0].id;
    });
  }, [approvalAttentionKey, initialNodeId, tab]);

  useEffect(() => {
    if (tab !== "run" || !selectedRun || selectedRun.status !== "blocked") {
      setRecovery(undefined);
      return;
    }
    let cancelled = false;
    void apiClient.getDagRecovery(selectedRun.id)
      .then(result => { if (!cancelled) setRecovery(result); })
      .catch(() => { if (!cancelled) setRecovery(undefined); });
    return () => { cancelled = true; };
  }, [selectedRun?.id, selectedRun?.revision, selectedRun?.status, tab]);

  const loadRecord = (next: DagWorkflowRecord | null) => {
    const copy = next ? cloneWorkflow(next.workflow) : blankWorkflow();
    setBaseline(JSON.stringify(copy));
    setEdgeFrom(""); setEdgeTo(""); setDraggingNodeId(null); setConnecting(null); setHoveredEdgeId(null);
    setSelectedEdgeId(undefined); setHighlightedEdgeIds(new Set());
    gestureRef.current = null;
    setRecord(next); setWorkflow(copy); setSelectedNodeId(copy.nodes[0]?.id);
    setModuleNodeIds(new Set()); setInspectedRoleId(undefined); setInspectedModuleId(undefined); setNotice("");
    if (window.matchMedia("(max-width: 900px)").matches) setLibraryCollapsed(true);
    window.requestAnimationFrame(() => {
      fitCanvas(copy.nodes);
    });
  };

  const navigate = (target: Destination) => {
    setPending(null);
    if (target === "close" || (typeof target === "object" && "kind" in target)) {
      onClose();
      if (typeof target === "object") target.afterClose?.();
    } else {
      loadRecord(target === "blank" ? null : target);
    }
  };

  const cancelPendingNavigation = () => {
    if (pending && isCloseDestination(pending) && typeof pending === "object") pending.afterCancel?.();
    setPending(null);
  };

  const savingPromiseRef = useRef<Promise<boolean> | null>(null);

  const requestNavigation = (target: Destination) => {
    if (pending) {
      if (isCloseDestination(target) && typeof target === "object") target.afterCancel?.();
      return;
    }
    if (busy) {
      // 保存过程中收到离开/跳转请求：等待本次保存结果，成功且已干净则继续跳往最新目标。
      if (isCloseDestination(target) && typeof target === "object" && savingPromiseRef.current) {
        const pendingSave = savingPromiseRef.current;
        void pendingSave.then((savedOk) => {
          if (savedOk && !isDirtyNow()) {
            navigate(target);
          } else {
            target.afterCancel?.();
          }
        });
        return;
      }
      if (isCloseDestination(target) && typeof target === "object") target.afterCancel?.();
      return;
    }
    if (isDirtyNow()) setPending(target);
    else navigate(target);
  };

  const requestLeaveRef = useRef<(afterClose?: () => void, afterCancel?: () => void) => void>(() => {});
  requestLeaveRef.current = (afterClose?: () => void, afterCancel?: () => void) => {
    requestNavigation({ kind: "close", afterClose, afterCancel });
  };
  useEffect(() => registerDagStudioLeaveHandler((afterClose, afterCancel) =>
    requestLeaveRef.current(afterClose, afterCancel)), []);

  useEffect(() => {
    return () => {
      if (dragMovedTimerRef.current !== null) window.clearTimeout(dragMovedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (tab !== "design") {
      setConnecting(null);
      setSpacePanMode(false);
      setDraggingNodeId(null);
      setCanvasPanning(false);
      setCanvasDropActive(false);
      gestureRef.current = null;
    }
  }, [tab]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.code === "Space" && tab === "design" && !isEditableTarget(event.target)) {
        event.preventDefault();
        setSpacePanMode(true);
        return;
      }
      if ((event.key === "Delete" || event.key === "Backspace") && tab === "design" && selectedEdgeId && !isEditableTarget(event.target) && !pending && !busy) {
        event.preventDefault();
        disconnectEdge(selectedEdgeId);
        return;
      }
      if (event.key !== "Escape" || event.repeat || event.defaultPrevented || pending || busy) return;
      if (connectingRef.current) {
        event.preventDefault();
        setConnecting(null);
        gestureRef.current = null;
        return;
      }
      event.preventDefault();
      if (isDirtyNow()) setPending("close");
      else onClose();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setSpacePanMode(false);
    };
    const onWindowBlur = () => setSpacePanMode(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [onClose, pending, busy, isDirtyNow, tab, selectedEdgeId, workflow]);

  const patchNode = (id: string, patch: Partial<DagNode>) => {
    setWorkflow(current => ({ ...current, nodes: current.nodes.map(node => node.id === id ? { ...node, ...patch } : node) }));
  };

  const patchReworkRule = (id: string, patch: Partial<DagWorkflow["reworkRules"][number]>) => {
    setWorkflow(current => ({
      ...current,
      reworkRules: current.reworkRules.map(rule => rule.id === id ? { ...rule, ...patch } : rule),
    }));
  };

  const addReworkRule = (from: string, to: string) => {
    setWorkflow(current => {
      if (!to || current.reworkRules.some(rule => rule.from === from && rule.to === to)) return current;
      return {
        ...current,
        reworkRules: [...current.reworkRules, { id: newId("rework"), from, to, maxReturns: 2, label: "未通过时返工" }],
      };
    });
  };

  const addRole = (role: DagRolePreset, position?: { x: number; y: number }) => {
    const id = newId(role.roleId);
    const placement = position
      ? { x: Math.max(0, Math.round(position.x - DAG_NODE_WIDTH / 2)), y: Math.max(0, Math.round(position.y - DAG_NODE_HEIGHT / 2)) }
      : findDagNodePosition(workflow.nodes, selectedNode);
    const node: DagNode = {
      id, kind: "agent", title: role.name, roleRef: { roleId: role.roleId, revision: role.revision },
      modulePrompt: "", prompt: role.defaultPrompt, harnessId: role.defaults.harnessId, modelId: role.defaults.modelId,
      modelSource: role.defaults.modelSource, ...(role.defaults.sharedConnectionId ? { sharedConnectionId: role.defaults.sharedConnectionId } : {}),
      access: role.defaults.access, outputMode: role.defaults.outputMode,
      outputFormat: "", assignmentTargets: [], approvalMessage: "",
      ...placement,
    };
    setWorkflow(current => ({ ...current, nodes: [...current.nodes, node] }));
    setSelectedNodeId(id);
    setInspectedRoleId(role.roleId);
  };

  const addControl = (kind: "approval" | "merge") => {
    const id = newId(kind);
    const node: DagNode = {
      id, kind, title: kind === "approval" ? "人工确认" : "合并改动", modulePrompt: "", prompt: "",
      harnessId: "creaone-native", modelId: "", modelSource: "inherit", access: "control", outputMode: "text",
      outputFormat: "", assignmentTargets: [], approvalMessage: kind === "approval" ? "请核对上游产物和执行范围" : "",
      ...findDagNodePosition(workflow.nodes, selectedNode),
    };
    setWorkflow(current => ({ ...current, nodes: [...current.nodes, node] }));
    setSelectedNodeId(id);
  };

  const removeNode = (id: string) => {
    setWorkflow(current => ({
      ...current,
      nodes: current.nodes.filter(node => node.id !== id).map(node => ({
        ...node, assignmentTargets: node.assignmentTargets.filter(target => target !== id),
      })),
      edges: current.edges.filter(edge => edge.from !== id && edge.to !== id),
      reworkRules: current.reworkRules.filter(rule => rule.from !== id && rule.to !== id),
    }));
    if (selectedNodeId === id) setSelectedNodeId(undefined);
    setSelectedEdgeId(undefined);
    setHighlightedEdgeIds(new Set());
    setModuleNodeIds(current => {
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  };

  const duplicateNode = (id: string) => {
    const source = workflow.nodes.find(node => node.id === id);
    if (!source) return;
    const copyId = newId(source.kind);
    const copy: DagNode = {
      ...structuredClone(source), id: copyId, title: `${source.title} 副本`,
      ...findDagNodePosition(workflow.nodes, source),
    };
    setWorkflow(current => ({ ...current, nodes: [...current.nodes, copy] }));
    setSelectedNodeId(copyId);
    setNotice("已复制节点。复制会保留独立配置，但不会自动复制连线与返工规则。");
  };

  const evaluateConnection = useCallback((
    fromId: string,
    toId: string,
  ): { ok: true } | { ok: false; reason: string; shortReason: string; cyclePath?: string[] } => {
    const current = workflowRef.current;
    const from = current.nodes.find(node => node.id === fromId);
    const to = current.nodes.find(node => node.id === toId);
    if (!from || !to) {
      return { ok: false, reason: "请选择连接起点和终点", shortReason: "目标不存在" };
    }
    if (fromId === toId) {
      return { ok: false, reason: "不能重复连接，也不能连接节点自身", shortReason: "不能连向自身" };
    }
    if (current.edges.some(edge => edge.from === fromId && edge.to === toId)) {
      return { ok: false, reason: "不能重复连接，也不能连接节点自身", shortReason: "不能重复连接" };
    }
    const cyclePath = dagEdgePath(current.edges, toId, fromId);
    if (cyclePath.length) {
      const conflict = cyclePath
        .map(id => current.nodes.find(node => node.id === current.edges.find(edge => edge.id === id)?.from)?.title)
        .filter(Boolean).join(" → ");
      return {
        ok: false,
        reason: `无法连接：${from.title} → ${to.title} 会形成环路。请先断开已突出显示的连线（${conflict} → ${from.title}）。`,
        shortReason: "会形成环路",
        cyclePath,
      };
    }
    const currentValidation = validateDag(current);
    const before = new Set(currentValidation.issues.map(validationIssueKey));
    const edge = { id: "preview-edge", from: fromId, to: toId };
    const candidate = validateDag({ ...current, edges: [...current.edges, edge] });
    const introduced = candidate.issues.filter(issue => !before.has(validationIssueKey(issue)));
    if (introduced.length) {
      return {
        ok: false,
        reason: `无法连接：${introduced.map(issue => issue.message).join("；")}`,
        shortReason: introduced[0].message,
      };
    }
    return { ok: true };
  }, []);

  const connectNodes = useCallback((fromId: string, toId: string): boolean => {
    const check = evaluateConnection(fromId, toId);
    if (!check.ok) {
      if (check.cyclePath?.length) {
        setHighlightedEdgeIds(new Set(check.cyclePath));
        setSelectedEdgeId(check.cyclePath[0]);
      }
      setNotice(check.reason);
      return false;
    }
    const current = workflowRef.current;
    const from = current.nodes.find(node => node.id === fromId);
    const to = current.nodes.find(node => node.id === toId);
    const edge = { id: newId("edge"), from: fromId, to: toId };
    setWorkflow(prev => ({ ...prev, edges: [...prev.edges, edge] }));
    setSelectedEdgeId(edge.id);
    setHighlightedEdgeIds(new Set());
    setEdgeFrom("");
    setEdgeTo("");
    setNotice(`已连接：${from?.title ?? fromId} → ${to?.title ?? toId}`);
    return true;
  }, [evaluateConnection, setWorkflow]);

  const addEdge = () => {
    connectNodes(edgeFrom, edgeTo);
  };

  const disconnectEdge = (edgeId: string) => {
    const edge = workflow.edges.find(item => item.id === edgeId);
    if (!edge) return;
    const from = workflow.nodes.find(node => node.id === edge.from);
    const to = workflow.nodes.find(node => node.id === edge.to);
    setWorkflow(current => ({ ...current, edges: current.edges.filter(item => item.id !== edgeId) }));
    setSelectedEdgeId(current => current === edgeId ? undefined : current);
    setHighlightedEdgeIds(current => {
      if (!current.has(edgeId)) return current;
      const next = new Set(current);
      next.delete(edgeId);
      return next;
    });
    setNotice(`已断开连线：${from?.title ?? edge.from} → ${to?.title ?? edge.to}`);
  };

  const runPreview = async () => {
    const requestId = ++previewRequestRef.current;
    setPreviewBusy(true);
    try {
      const result = await apiClient.previewDagTemplate(workflow, task, sessionId);
      if (requestId !== previewRequestRef.current) return;
      setPreview(result);
      setShowValidationDetails(result.issues.length > 0);
      setNotice(result.ok
        ? `预检通过：${result.plan.length} 个节点可执行`
        : `预检未通过：${result.issues.length + result.blockers.length} 项需要处理`);
    } catch (error) {
      if (requestId !== previewRequestRef.current) return;
      setNotice(`试运行预检失败：${message(error)}`);
    } finally {
      if (requestId === previewRequestRef.current) setPreviewBusy(false);
    }
  };

  const openPreflightSettings = (tab: "models" | "harnesses") => {
    if (dirty || !record) {
      setNotice("请先保存当前模板，再从预检结果进入对应设置");
      return;
    }
    onOpenSettings?.(tab);
  };

  const insertModule = (module: DagModule, position?: { x: number; y: number }) => {
    const minX = module.nodes.length ? Math.min(...module.nodes.map(node => node.x)) : 0;
    const minY = module.nodes.length ? Math.min(...module.nodes.map(node => node.y)) : 0;
    const offset = position
      ? { x: Math.max(0, Math.round(position.x - minX)), y: Math.max(0, Math.round(position.y - minY)) }
      : { x: 80, y: Math.max(0, ...workflow.nodes.map(node => node.y + 180)) };
    const mapped = remapModule(module, workflow.nodes.length, offset);
    setWorkflow(current => ({
      ...current, nodes: [...current.nodes, ...mapped.nodes], edges: [...current.edges, ...mapped.edges],
      reworkRules: [...current.reworkRules, ...mapped.rules],
    }));
    setSelectedNodeId(mapped.nodes[0]?.id);
    setModuleNodeIds(new Set());
    setNotice(module.ports?.inputs.length || module.ports?.outputs.length
      ? `已插入 ${module.name}。待连接输入：${module.ports.inputs.join("、") || "无"}；待连接输出：${module.ports.outputs.join("、") || "无"}`
      : `已插入 ${module.name}`);
  };

  const save = async (copy: boolean, destination?: Destination): Promise<boolean> => {
    if (busy || savingPromiseRef.current || deletingTemplate) return false;
    const submitted = cloneWorkflow(workflowRef.current);
    if (!validateDag(submitted).ok) { setNotice("请先修复校验问题"); return false; }
    const submittedBaseline = JSON.stringify(submitted);
    setBusy(true);
    let resolveSaving!: (ok: boolean) => void;
    const savingPromise = new Promise<boolean>((resolve) => {
      resolveSaving = resolve;
    });
    savingPromiseRef.current = savingPromise;
    let savedOk = false;
    try {
      const saved = record && !copy
        ? await apiClient.updateDagTemplate(record.graphId, record.revision, submitted)
        : await apiClient.saveDagTemplate(submitted);
      savedOk = true;
      setTemplates(current => [saved, ...current.filter(item => item.graphId !== saved.graphId)]);
      if (JSON.stringify(workflowRef.current) !== submittedBaseline) {
        // 服务端只保存了提交时的快照。推进版本和保存基线，但绝不能覆盖较新的草稿或自动离开。
        setRecord(saved);
        setBaseline(JSON.stringify(saved.workflow));
        cancelPendingNavigation();
        setNotice(`已保存 ${saved.workflow.name} · v${saved.revision}，保存期间的修改已保留${isDirtyNow() ? "（未保存）" : ""}`);
        return true;
      }
      if (destination) {
        setBaseline(JSON.stringify(submitted));
        navigate(typeof destination === "object" && "graphId" in destination && destination.graphId === saved.graphId ? saved : destination);
        return true;
      }
      loadRecord(saved);
      setNotice(`已保存 ${saved.workflow.name} · v${saved.revision}`);
      return true;
    } catch (error) {
      cancelPendingNavigation();
      setNotice("保存失败，草稿已保留。" + message(error));
      return false;
    } finally {
      if (savingPromiseRef.current === savingPromise) savingPromiseRef.current = null;
      resolveSaving(savedOk);
      setBusy(false);
    }
  };

  const deleteSavedTemplate = async () => {
    const target = templateToDelete;
    if (!target || deletingTemplate || busy || savingPromiseRef.current) return;
    setDeletingTemplate(true);
    try {
      await apiClient.deleteDagTemplate(target.graphId);
      setTemplates(current => current.filter(item => item.graphId !== target.graphId));
      if (record?.graphId === target.graphId) {
        const next = blankWorkflow();
        setRecord(null);
        setWorkflow(next);
        setBaseline(JSON.stringify(next));
        setSelectedNodeId(next.nodes[0]?.id);
        setEdgeFrom("");
        setEdgeTo("");
        setSelectedEdgeId(undefined);
        setHighlightedEdgeIds(new Set());
        setPreview(undefined);
      }
      setTemplateToDelete(null);
      setNotice(`已删除模板「${target.workflow.name}」，历史运行不受影响`);
    } catch (error) {
      setTemplateToDelete(null);
      setNotice(`删除模板失败：${message(error)}`);
    } finally {
      setDeletingTemplate(false);
    }
  };

  const saveModule = async () => {
    if (!moduleName.trim()) { setNotice("请填写模块名称"); return; }
    if (moduleNodeIds.size === 0) { setNotice("请先勾选要保存为模块的节点"); return; }
    setBusy(true);
    try {
      const ids = moduleNodeIds;
      const selectedNodes = workflow.nodes.filter(node => ids.has(node.id)).map(node => ({
        ...structuredClone(node),
        assignmentTargets: node.assignmentTargets.filter(target => ids.has(target)),
      }));
      const inputs = workflow.edges.filter(edge => !ids.has(edge.from) && ids.has(edge.to))
        .map(edge => workflow.nodes.find(node => node.id === edge.from)?.title ?? edge.from);
      const outputs = workflow.edges.filter(edge => ids.has(edge.from) && !ids.has(edge.to))
        .map(edge => workflow.nodes.find(node => node.id === edge.to)?.title ?? edge.to);
      const module = await apiClient.saveDagModule({
        moduleId: newId("module"), name: moduleName.trim(), description: moduleDescription.trim(),
        modulePrompt, ports: { inputs: [...new Set(inputs)], outputs: [...new Set(outputs)] },
        nodes: selectedNodes,
        edges: structuredClone(workflow.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to))),
        reworkRules: structuredClone(workflow.reworkRules.filter(rule => ids.has(rule.from) && ids.has(rule.to))),
      });
      setModules(current => [...current, module]); setModuleName(""); setModuleDescription(""); setModulePrompt("");
      setModuleNodeIds(new Set()); setInspectedModuleId(module.moduleId); setNotice(`已保存模块：${module.name}`);
    } catch (error) { setNotice(message(error)); }
    finally { setBusy(false); }
  };

  const start = async (queued: boolean) => {
    if (dirty) { setNotice("请先保存当前更改，再启动或加入队列"); return; }
    if (!sessionId || !record || !task.trim()) { setNotice("请先保存模板并填写本次任务"); return; }
    setBusy(true);
    try {
      const checked = await apiClient.previewDagTemplate(workflow, task, sessionId);
      setPreview(checked);
      setShowValidationDetails(checked.issues.length > 0);
      if (!checked.ok) {
        setNotice(`预检未通过：${checked.blockers[0]?.message ?? checked.issues[0]?.message ?? "请先处理检查结果"}`);
        return;
      }
      const input = { graphId: record.graphId, revision: record.revision, prompt: task.trim(), triggerSource: "manual" as const, triggerReason: "Studio 手动启动" };
      let run: DagWorkflowRun | undefined;
      if (queued) {
        const messageQueue = await apiClient.queueDagWorkflow(sessionId, input);
        run = (await apiClient.listDagRuns(sessionId)).find(item => item.id === messageQueue.dagRunId);
      } else {
        run = await apiClient.startDagWorkflow(sessionId, input);
      }
      setTask(""); setTab("run"); await refreshRuns();
      if (run) setSelectedRunId(run.id);
      onRunStarted?.(); setNotice(queued ? "已按当前版本入队" : "已启动");
    } catch (error) { setNotice(message(error)); }
    finally { setBusy(false); }
  };

  const decide = async (run: DagWorkflowRun, nodeId: string, decision: "approve" | "rework" | "reject", targetId?: string) => {
    const attempt = run.state.nodes[nodeId]?.attempts.at(-1);
    if (!attempt) return;
    setBusy(true);
    try {
      const validationActions = run.workflow.requiredActions;
      if (decision === "approve" && (run.workflow.requiredActions?.length ?? 0) > 0) {
        const confirmed = await confirmAction({
          title: "授权执行必需项目验证？",
          description: `本次批准将授权在最终候选上执行：${run.workflow.requiredActions!.join("、")}\n确认会同时冻结命令与项目配置。`,
          confirmLabel: "批准并授权",
        });
        if (!confirmed) {
          setBusy(false);
          return;
        }
      }
      let feedback = "";
      if (decision === "reject") {
        const input = await promptInput({
          title: "停止原因",
          description: "可选填写拒绝继续执行的原因。",
          defaultValue: "用户拒绝继续",
          confirmLabel: "拒绝并停止",
          tone: "danger",
        });
        if (input === null) {
          setBusy(false);
          return;
        }
        feedback = input;
      }
      await apiClient.decideDagNode(run.id, {
        nodeId, attemptId: attempt.id, decision, feedback, expectedRevision: run.revision,
        ...(targetId ? { targetId } : {}), ...(validationActions ? { validationActions } : {}),
      });
      await refreshRuns();
    } catch (error) { setNotice(message(error)); }
    finally { setBusy(false); }
  };

  const canvasHeight = Math.max(520, ...workflow.nodes.map(node => node.y + 190));
  const canvasWidth = Math.max(1000, ...workflow.nodes.map(node => node.x + 270));
  const runDisplayNodes = layoutOverlappingNodes(selectedRun?.workflow.nodes ?? [], selectedRun?.workflow.edges ?? []);
  const runDisplayById = new Map(runDisplayNodes.map(node => [node.id, node]));
  const runCanvasHeight = Math.max(430, ...runDisplayNodes.map(node => node.y + 160));
  const runCanvasWidth = Math.max(760, ...runDisplayNodes.map(node => node.x + 250));

  const screenToWorld = useCallback((clientX: number, clientY: number) => {
    const surface = canvasSurfaceRef.current;
    if (!surface) return { x: 0, y: 0 };
    const rect = surface.getBoundingClientRect();
    const currentZoom = zoomRef.current || 1;
    return {
      x: (clientX - rect.left) / currentZoom,
      y: (clientY - rect.top) / currentZoom,
    };
  }, []);

  const markDragMoved = () => {
    dragMovedRef.current = true;
    if (dragMovedTimerRef.current !== null) window.clearTimeout(dragMovedTimerRef.current);
  };

  const clearDragMovedDeferred = () => {
    if (dragMovedTimerRef.current !== null) window.clearTimeout(dragMovedTimerRef.current);
    dragMovedTimerRef.current = window.setTimeout(() => {
      dragMovedRef.current = false;
      dragMovedTimerRef.current = null;
    }, 0);
  };

  const captureViewportPointer = (pointerId: number) => {
    try {
      canvasViewportRef.current?.setPointerCapture(pointerId);
    } catch {
      // 忽略合成事件等未激活指针捕获时的异常
    }
  };

  const releaseViewportPointer = (pointerId: number) => {
    try {
      if (canvasViewportRef.current?.hasPointerCapture(pointerId)) {
        canvasViewportRef.current.releasePointerCapture(pointerId);
      }
    } catch {
      // 忽略已释放时的异常
    }
  };

  /** 从节点输入/输出端口按下：支持拖出连线，也支持单击后点击目标完成连线。 */
  const handlePortPointerDown = (
    event: React.PointerEvent<HTMLButtonElement>,
    node: DagNode,
    side: "in" | "out",
  ) => {
    if (event.button !== 0 || spacePanMode) return;
    event.stopPropagation();
    event.preventDefault();

    const active = connectingRef.current;
    if (active?.mode === "click") {
      if (active.sourceNodeId === node.id && active.side === side) {
        setConnecting(null);
        return;
      }
      if (active.sourceNodeId !== node.id) {
        const fromId = active.side === "out" ? active.sourceNodeId : node.id;
        const toId = active.side === "out" ? node.id : active.sourceNodeId;
        connectNodes(fromId, toId);
        setConnecting(null);
        return;
      }
    }

    const cursor = screenToWorld(event.clientX, event.clientY);
    gestureRef.current = {
      kind: "connect-drag",
      pointerId: event.pointerId,
      sourceNodeId: node.id,
      side,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
    setConnecting({
      sourceNodeId: node.id,
      side,
      mode: "drag",
      cursor,
      targetNodeId: null,
    });
    captureViewportPointer(event.pointerId);
  };

  /** 节点卡片按下：整卡可拖动；若正处于点选连线态，直接完成连接到该节点。 */
  const handleNodePointerDown = (event: React.PointerEvent<HTMLElement>, node: DagNode) => {
    if (event.button === 1 || spacePanMode) return;
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest(".dag-port")) return;

    const active = connectingRef.current;
    if (active?.mode === "click") {
      event.stopPropagation();
      event.preventDefault();
      if (active.sourceNodeId === node.id) {
        setConnecting(null);
        return;
      }
      const fromId = active.side === "out" ? active.sourceNodeId : node.id;
      const toId = active.side === "out" ? node.id : active.sourceNodeId;
      connectNodes(fromId, toId);
      setConnecting(null);
      return;
    }

    event.stopPropagation();
    gestureRef.current = {
      kind: "node",
      pointerId: event.pointerId,
      nodeId: node.id,
      startX: event.clientX,
      startY: event.clientY,
      originX: node.x,
      originY: node.y,
      moved: false,
    };
  };

  /** 画布空白区按下：启动长按拖动画布平移。 */
  const handleCanvasViewportPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const isMiddle = event.button === 1;
    if (event.button !== 0 && !isMiddle) return;
    const target = event.target as HTMLElement;
    if (!isMiddle && !spacePanMode) {
      if (target.closest(".dag-port, .dag-edge-hit, .dag-edge-disconnect, .dag-canvas-hint, .dag-node")) {
        return;
      }
    }
    event.preventDefault();
    gestureRef.current = {
      kind: "pan",
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originPanX: panRef.current.x,
      originPanY: panRef.current.y,
      moved: false,
    };
    setCanvasPanning(true);
    captureViewportPointer(event.pointerId);
  };

  const handleCanvasViewportPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (gesture && gesture.pointerId === event.pointerId) {
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      if (gesture.kind === "pan") {
        if (!gesture.moved && Math.hypot(dx, dy) > 2) {
          gesture.moved = true;
          autoFitCanvas.current = false;
        }
        setPan({
          x: gesture.originPanX + dx,
          y: gesture.originPanY + dy,
        });
        return;
      }
      if (gesture.kind === "node") {
        if (!gesture.moved && Math.hypot(dx, dy) <= DRAG_ACTIVATION_PX) return;
        if (!gesture.moved) {
          gesture.moved = true;
          markDragMoved();
          autoFitCanvas.current = false;
          setDraggingNodeId(gesture.nodeId);
          setSelectedNodeId(gesture.nodeId);
          captureViewportPointer(event.pointerId);
        }
        const currentZoom = zoomRef.current || 1;
        const nextX = Math.max(0, Math.round(gesture.originX + dx / currentZoom));
        const nextY = Math.max(0, Math.round(gesture.originY + dy / currentZoom));
        patchNode(gesture.nodeId, { x: nextX, y: nextY });
        return;
      }
      if (gesture.kind === "connect-drag") {
        if (!gesture.moved && Math.hypot(dx, dy) > DRAG_ACTIVATION_PX) {
          gesture.moved = true;
        }
        const cursor = screenToWorld(event.clientX, event.clientY);
        const targetNodeId = findSnapConnectionTarget(
          cursor,
          workflowRef.current.nodes,
          gesture.sourceNodeId,
          gesture.side,
        );
        setConnecting({
          sourceNodeId: gesture.sourceNodeId,
          side: gesture.side,
          mode: "drag",
          cursor,
          targetNodeId,
        });
        return;
      }
    }

    const active = connectingRef.current;
    if (active?.mode === "click") {
      const cursor = screenToWorld(event.clientX, event.clientY);
      const targetNodeId = findSnapConnectionTarget(
        cursor,
        workflowRef.current.nodes,
        active.sourceNodeId,
        active.side,
      );
      setConnecting(prev => prev && prev.mode === "click"
        ? { ...prev, cursor, targetNodeId }
        : prev);
    }
  };

  const endCanvasGesture = (event: React.PointerEvent<HTMLDivElement>, cancelled = false) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    releaseViewportPointer(event.pointerId);

    if (gesture.kind === "pan") {
      setCanvasPanning(false);
      if (!cancelled && !gesture.moved) {
        setSelectedEdgeId(undefined);
        setHighlightedEdgeIds(new Set());
        setConnecting(null);
      }
      return;
    }

    if (gesture.kind === "node") {
      setDraggingNodeId(null);
      if (gesture.moved) {
        clearDragMovedDeferred();
      }
      return;
    }

    if (gesture.kind === "connect-drag") {
      if (cancelled) {
        setConnecting(null);
        return;
      }
      if (!gesture.moved) {
        // 单击端口后进入点选连线态，再点击任意目标节点或端口即可完成连接
        setConnecting({
          sourceNodeId: gesture.sourceNodeId,
          side: gesture.side,
          mode: "click",
          cursor: screenToWorld(event.clientX, event.clientY),
          targetNodeId: null,
        });
        setNotice(gesture.side === "out"
          ? "请点击目标节点或左侧圆点完成连线（按 Esc 取消）"
          : "请点击起点节点或右侧圆点完成连线（按 Esc 取消）");
        return;
      }
      const cursor = screenToWorld(event.clientX, event.clientY);
      const targetNodeId = findSnapConnectionTarget(
        cursor,
        workflowRef.current.nodes,
        gesture.sourceNodeId,
        gesture.side,
      );
      if (targetNodeId) {
        const fromId = gesture.side === "out" ? gesture.sourceNodeId : targetNodeId;
        const toId = gesture.side === "out" ? targetNodeId : gesture.sourceNodeId;
        connectNodes(fromId, toId);
      }
      setConnecting(null);
    }
  };

  /** 运行态画布支持空白处长按拖拽平移滚动。 */
  const handleRunViewportPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const isMiddle = event.button === 1;
    if (event.button !== 0 && !isMiddle) return;
    const target = event.target as HTMLElement;
    if (!isMiddle && target.closest(".dag-run-node")) return;
    const viewport = runCanvasViewportRef.current;
    if (!viewport) return;
    event.preventDefault();
    runPanRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft: viewport.scrollLeft,
      originTop: viewport.scrollTop,
    };
    setRunCanvasPanning(true);
    try {
      viewport.setPointerCapture(event.pointerId);
    } catch {
      // 忽略异常
    }
  };

  const handleRunViewportPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = runPanRef.current;
    const viewport = runCanvasViewportRef.current;
    if (!drag || !viewport || drag.pointerId !== event.pointerId) return;
    viewport.scrollLeft = drag.originLeft - (event.clientX - drag.startX);
    viewport.scrollTop = drag.originTop - (event.clientY - drag.startY);
  };

  const endRunViewportPan = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = runPanRef.current;
    const viewport = runCanvasViewportRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    runPanRef.current = null;
    setRunCanvasPanning(false);
    try {
      if (viewport?.hasPointerCapture(event.pointerId)) {
        viewport.releasePointerCapture(event.pointerId);
      }
    } catch {
      // 忽略异常
    }
  };

  const handleResourceDragStart = (event: React.DragEvent, payload: DragItemPayload) => {
    event.dataTransfer.setData(DAG_DRAG_MIME, JSON.stringify(payload));
    event.dataTransfer.effectAllowed = "copy";
  };

  const handleCanvasDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes(DAG_DRAG_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!canvasDropActive) setCanvasDropActive(true);
  };

  const handleCanvasDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setCanvasDropActive(false);
  };

  const handleCanvasDrop = (event: React.DragEvent<HTMLDivElement>) => {
    setCanvasDropActive(false);
    const raw = event.dataTransfer.getData(DAG_DRAG_MIME);
    if (!raw) return;
    event.preventDefault();
    try {
      const payload = JSON.parse(raw) as DragItemPayload;
      const point = screenToWorld(event.clientX, event.clientY);
      autoFitCanvas.current = false;
      if (payload.kind === "role") {
        const role = roles.find(item => item.roleId === payload.roleId);
        if (role) addRole(role, point);
      } else if (payload.kind === "module") {
        const mod = modules.find(item => item.moduleId === payload.moduleId);
        if (mod) insertModule(mod, point);
      }
    } catch {
      // 忽略无法解析的拖放数据
    }
  };

  const fitCanvas = (nodes: readonly DagNode[] = workflow.nodes) => {
    const viewport = canvasViewportRef.current;
    if (!viewport) return;
    const hint = viewport.querySelector<HTMLElement>(".dag-canvas-hint");
    const bottomInset = hint && getComputedStyle(hint).display !== "none" ? 26 : 0;
    const fit = calculateDagFit(nodes, viewport.clientWidth, viewport.clientHeight, {
      stageOffset: DAG_STAGE_OFFSET,
      bottomInset,
    });
    if (!fit) return;
    autoFitCanvas.current = true;
    setZoom(fit.zoom);
    setPan({
      x: -(fit.contentCenterX - viewport.clientWidth / 2),
      y: -(fit.contentCenterY - viewport.clientHeight / 2),
    });
  };

  useEffect(() => {
    const viewport = canvasViewportRef.current;
    if (!viewport || tab !== "design") return;
    const syncSize = () => {
      setViewportSize(current => (
        current.width === viewport.clientWidth && current.height === viewport.clientHeight
          ? current
          : { width: viewport.clientWidth, height: viewport.clientHeight }
      ));
    };
    syncSize();
    const observer = new ResizeObserver(() => {
      syncSize();
      if (autoFitCanvas.current) fitCanvas(workflow.nodes);
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [tab, workflow.nodes]);

  /** 注册非 passive 滚轮监听，实现围绕光标平滑缩放画布。 */
  useEffect(() => {
    const viewport = canvasViewportRef.current;
    if (!viewport || tab !== "design") return;
    const onNativeWheel = (event: WheelEvent) => {
      event.preventDefault();
      autoFitCanvas.current = false;
      const rect = viewport.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      const cursorY = event.clientY - rect.top;
      const currentZoom = zoomRef.current;
      const step = Math.abs(event.deltaY) >= 40 ? (event.deltaY < 0 ? 0.1 : -0.1) : -event.deltaY * 0.0025;
      const nextZoom = clamp(Number((currentZoom + step).toFixed(3)), Math.min(currentZoom, 0.2), 1.8);
      const zoomed = computeDagZoomAroundPoint(panRef.current, currentZoom, nextZoom, cursorX, cursorY, DAG_STAGE_OFFSET);
      setZoom(zoomed.zoom);
      setPan(zoomed.pan);
    };
    viewport.addEventListener("wheel", onNativeWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onNativeWheel);
  }, [tab]);

  const adjustZoom = (amount: number) => {
    autoFitCanvas.current = false;
    const viewport = canvasViewportRef.current;
    const currentZoom = zoomRef.current;
    const nextZoom = clamp(Number((currentZoom + amount).toFixed(2)), Math.min(currentZoom, 0.05), 1.8);
    if (!viewport) {
      setZoom(nextZoom);
      return;
    }
    const zoomed = computeDagZoomAroundPoint(
      panRef.current,
      currentZoom,
      nextZoom,
      viewport.clientWidth / 2,
      viewport.clientHeight / 2,
      DAG_STAGE_OFFSET,
    );
    setZoom(zoomed.zoom);
    setPan(zoomed.pan);
  };

  const visibleCanvasCenter = (viewport: HTMLDivElement) => {
    const inspector = document.getElementById("dag-design-inspector");
    const overlayWidth = inspector && inspectorOpen && getComputedStyle(inspector).position === "absolute"
      ? inspector.getBoundingClientRect().width
      : 0;
    const usableWidth = Math.max(120, viewport.clientWidth - overlayWidth);
    return { x: usableWidth / 2, y: viewport.clientHeight / 2 };
  };

  const focusNode = () => {
    if (!selectedNode) return;
    autoFitCanvas.current = false;
    setZoom(1);
    const viewport = canvasViewportRef.current;
    if (!viewport) return;
    const center = visibleCanvasCenter(viewport);
    setPan({
      x: center.x - DAG_STAGE_OFFSET.x - (selectedNode.x + DAG_NODE_WIDTH / 2),
      y: center.y - DAG_STAGE_OFFSET.y - (selectedNode.y + DAG_NODE_HEIGHT / 2),
    });
  };

  const resetZoomToActual = () => {
    autoFitCanvas.current = false;
    const viewport = canvasViewportRef.current;
    if (!viewport) {
      setZoom(1);
      return;
    }
    const center = visibleCanvasCenter(viewport);
    if (selectedNode) {
      setZoom(1);
      setPan({
        x: center.x - DAG_STAGE_OFFSET.x - (selectedNode.x + DAG_NODE_WIDTH / 2),
        y: center.y - DAG_STAGE_OFFSET.y - (selectedNode.y + DAG_NODE_HEIGHT / 2),
      });
      return;
    }
    const zoomed = computeDagZoomAroundPoint(
      panRef.current,
      zoomRef.current || 1,
      1,
      center.x,
      center.y,
      DAG_STAGE_OFFSET,
    );
    const bounds = getDagNodeBounds(workflow.nodes);
    setZoom(zoomed.zoom);
    if (bounds && !isDagContentOverflowing(workflow.nodes, viewport.clientWidth, viewport.clientHeight, zoomed.pan, 1, DAG_STAGE_OFFSET)) {
      setPan(zoomed.pan);
    } else if (bounds) {
      // 未选中节点时按 100% 展示，优先确保流程中心仍在可见画布附近。
      setPan({
        x: center.x - DAG_STAGE_OFFSET.x - (bounds.minX + bounds.maxX) / 2,
        y: center.y - DAG_STAGE_OFFSET.y - (bounds.minY + bounds.maxY) / 2,
      });
    } else {
      setPan(zoomed.pan);
    }
  };

  const isOverviewZoom = zoom < DAG_OVERVIEW_ZOOM_THRESHOLD;
  const contentOverflows = useMemo(
    () => isDagContentOverflowing(workflow.nodes, viewportSize.width, viewportSize.height, pan, zoom, DAG_STAGE_OFFSET),
    [workflow.nodes, viewportSize.width, viewportSize.height, pan, zoom],
  );
  const minimapProjection = useMemo(
    () => contentOverflows
      ? computeDagMinimapProjection(workflow.nodes, viewportSize.width, viewportSize.height, pan, zoom, DAG_STAGE_OFFSET)
      : null,
    [contentOverflows, workflow.nodes, viewportSize.width, viewportSize.height, pan, zoom],
  );

  const panToMinimapEvent = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!minimapProjection) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const mapX = ((event.clientX - rect.left) / rect.width) * minimapProjection.width;
    const mapY = ((event.clientY - rect.top) / rect.height) * minimapProjection.height;
    autoFitCanvas.current = false;
    setPan(dagMinimapPointToPan(
      minimapProjection,
      mapX,
      mapY,
      viewportSize.width,
      viewportSize.height,
      zoomRef.current || 1,
      DAG_STAGE_OFFSET,
    ));
  };

  const openLibrary = (section: typeof libraryTab) => {
    if (window.matchMedia("(max-width: 900px)").matches) setInspectorOpen(false);
    setLibraryTab(section);
    setLibraryCollapsed(false);
  };

  const toggleInspector = (open: boolean) => {
    if (open && window.matchMedia("(max-width: 900px)").matches) setLibraryCollapsed(true);
    setInspectorOpen(open);
  };

  const selectRunNode = (nodeId: string, reveal = false) => {
    setSelectedRunNodeId(nodeId);
    setDagRetrySelection(null);
    toggleInspector(true);
    if (!reveal) return;
    window.requestAnimationFrame(() => {
      const node = Array.from(runCanvasViewportRef.current?.querySelectorAll<HTMLButtonElement>("[data-run-node-id]") ?? [])
        .find(item => item.dataset.runNodeId === nodeId);
      node?.scrollIntoView({
        block: "center",
        inline: "center",
        behavior: document.documentElement.dataset.reducedMotion === "on" ? "auto" : "smooth",
      });
      node?.focus({ preventScroll: true });
    });
  };

  const moveTabFocus = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    activate: (button: HTMLButtonElement) => void,
  ) => {
    const previousKey = event.key === "ArrowLeft" || event.key === "Left";
    const nextKey = event.key === "ArrowRight" || event.key === "Right";
    if (!previousKey && !nextKey && event.key !== "Home" && event.key !== "End") return;
    const tabs = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') || []);
    const current = tabs.indexOf(event.currentTarget);
    if (current < 0 || !tabs.length) return;
    event.preventDefault();
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : (current + (nextKey ? 1 : -1) + tabs.length) % tabs.length;
    activate(tabs[nextIndex]);
    tabs[nextIndex].focus();
  };

  const studio = <div className={`ux dag-studio ${libraryCollapsed ? "is-library-collapsed" : ""} ${inspectorOpen ? "" : "is-inspector-collapsed"}`} role="dialog"
    aria-modal="true" aria-label="自由编排 Studio" tabIndex={-1}>
    <header className="dag-topbar">
      <div className="dag-topbar-leading">
        <button className="dag-back-button" type="button" onClick={() => requestNavigation("close")} aria-label="返回编排工作台" title="返回编排工作台">
          <ArrowLeft size={16} />
        </button>
        <span className="dag-brand-mark" aria-hidden="true"><Workflow size={17} /></span>
        {dirty && <span className="dag-dirty" role="status">未保存</span>}
        <div className="dag-topbar-title">
          <strong>自由编排</strong>
          <span>{tab === "design" ? workflow.name || "未命名流程" : selectedRun?.workflow.name || "运行记录"}</span>
        </div>
      </div>

      <div className="dag-tabs" role="tablist" aria-label="Studio 视图" data-active={tab}>
        <span className="dag-tabs-thumb" aria-hidden="true" />
        <button type="button" role="tab" aria-selected={tab === "design"} tabIndex={tab === "design" ? 0 : -1}
          onClick={() => setTab("design")} onKeyDown={event => moveTabFocus(event, () => setTab("design"))}>设计</button>
        <button type="button" role="tab" aria-selected={tab === "run"} tabIndex={tab === "run" ? 0 : -1}
          onClick={() => { setTab("run"); void refreshRuns(); }} onKeyDown={event => moveTabFocus(event, () => { setTab("run"); void refreshRuns(); })}>运行</button>
      </div>

      <div className="dag-topbar-actions">
        {tab === "design" && (
          <button className="dag-button is-quiet" type="button" disabled={busy || !validation.ok} onClick={() => void save(false)}>
            <Save size={14} /> 保存
          </button>
        )}
        {record && tab === "design" && <span className="dag-version-pill">版本 v{record.revision}</span>}
        <button className="dag-icon-button dag-inspector-toggle" type="button"
          aria-label={inspectorOpen ? "收起检查器" : "展开检查器"} aria-expanded={inspectorOpen}
          aria-controls={tab === "design" ? "dag-design-inspector" : "dag-run-inspector"}
          onClick={() => toggleInspector(!inspectorOpen)}>
          {inspectorOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
        </button>
        <button className="dag-icon-button" type="button" onClick={() => requestNavigation("close")} aria-label="关闭自由编排"><X size={17} /></button>
      </div>
    </header>

    {tab === "design" ? (
      <div className="dag-design-layout" inert={busy}>
        <aside className={`dag-resource-pane ${libraryCollapsed ? "is-collapsed" : ""}`} aria-label="流程资源库">
          <div className="dag-rail" aria-label="折叠的资源库">
            <button type="button" className={libraryTab === "templates" ? "is-active" : ""} onClick={() => openLibrary("templates")} title="完整模板" aria-label="完整模板"><FolderOpen size={18} /></button>
            <button type="button" className={libraryTab === "roles" ? "is-active" : ""} onClick={() => openLibrary("roles")} title="角色库" aria-label="角色库"><Users size={18} /></button>
            <button type="button" className={libraryTab === "modules" ? "is-active" : ""} onClick={() => openLibrary("modules")} title="流程模块" aria-label="流程模块"><Boxes size={18} /></button>
          </div>

          <div className="dag-library-full">
            <div className="dag-pane-heading">
              <div><span className="dag-eyebrow">资源库</span><strong>从已有内容开始</strong></div>
              <button className="dag-icon-button is-small" type="button" onClick={() => setLibraryCollapsed(true)} aria-label="折叠资源库"><PanelLeftClose size={15} /></button>
            </div>

            <div className="dag-library-tabs" role="tablist" aria-label="资源类型">
              <button type="button" role="tab" aria-selected={libraryTab === "templates"} tabIndex={libraryTab === "templates" ? 0 : -1}
                onClick={() => setLibraryTab("templates")} onKeyDown={event => moveTabFocus(event, () => setLibraryTab("templates"))}><FolderOpen size={14} />模板</button>
              <button type="button" role="tab" aria-selected={libraryTab === "roles"} tabIndex={libraryTab === "roles" ? 0 : -1}
                onClick={() => setLibraryTab("roles")} onKeyDown={event => moveTabFocus(event, () => setLibraryTab("roles"))}><Users size={14} />角色</button>
              <button type="button" role="tab" aria-selected={libraryTab === "modules"} tabIndex={libraryTab === "modules" ? 0 : -1}
                onClick={() => setLibraryTab("modules")} onKeyDown={event => moveTabFocus(event, () => setLibraryTab("modules"))}><Boxes size={14} />模块</button>
            </div>

            <div className="dag-library-scroll" ref={libraryScrollRef}>
              {libraryTab === "templates" && <>
                <button className="dag-primary-row" type="button" onClick={() => requestNavigation("blank")}><Plus size={15} /><span><strong>空白流程</strong><small>从一个 Agent 开始自由连接</small></span></button>
                <div className="dag-list-label">已保存模板</div>
                <div className="dag-resource-list">
                  {templates.map(item => (
                    <div key={item.graphId} className="dag-template-row">
                      <button type="button" className={`dag-resource-row ${record?.graphId === item.graphId ? "is-selected" : ""}`} onClick={() => requestNavigation(item)}>
                        <span className="dag-resource-icon"><Workflow size={15} /></span>
                        <span className="dag-resource-copy"><strong>{item.workflow.name}</strong><small>{item.workflow.description || `${item.workflow.nodes.length} 个节点`} · v{item.revision}</small></span>
                        <ChevronRight size={14} className="dag-row-arrow" />
                      </button>
                      {!BUILTIN_TEMPLATE_IDS.has(item.graphId) && <button type="button" className="dag-row-delete"
                        title={`删除${item.workflow.name}`} aria-label={`删除模板 ${item.workflow.name}`} disabled={busy || deletingTemplate}
                        onClick={() => setTemplateToDelete(item)}><Trash2 size={14} /></button>}
                    </div>
                  ))}
                  {!templates.length && <div className="dag-inline-empty"><FolderOpen size={22} /><span>还没有保存的完整模板</span></div>}
                </div>
              </>}

              {libraryTab === "roles" && <>
                <button className="dag-primary-row" type="button" onClick={() => setEditRole({
                  roleId: newId("role"), revision: 1, origin: "custom", name: "", description: "", defaultPrompt: "",
                  defaults: { harnessId: "creaone-native", modelId: "", modelSource: "inherit", access: "read_only", outputMode: "text" },
                })}><Plus size={15} /><span><strong>新建角色</strong><small>配置名称、职责和默认提示词</small></span></button>
                <div className="dag-list-label">可用角色</div>
                <div className="dag-resource-list">
                  {roles.map(role => (
                    <div key={role.roleId} className={`dag-resource-row ${inspectedRoleId === role.roleId ? "is-selected" : ""}`}
                      draggable onDragStart={event => handleResourceDragStart(event, { kind: "role", roleId: role.roleId })}>
                      <button type="button" className="dag-resource-main" aria-expanded={inspectedRoleId === role.roleId}
                        onClick={() => { setInspectedRoleId(role.roleId); setEditRole(null); if (libraryScrollRef.current) libraryScrollRef.current.scrollTop = 0; }}>
                        <span className="dag-role-monogram">{{ builtin: "内", custom: "自" }[role.origin] || "角"}</span>
                        <span className="dag-resource-copy"><strong>{role.name}</strong><small>{role.description || "点击查看职责与默认提示词"}</small></span>
                      </button>
                      <button type="button" className="dag-row-add" title={`加入${role.name}`} aria-label={`把${role.name}加入当前流程`} onClick={() => addRole(role)}><Plus size={15} /></button>
                    </div>
                  ))}
                </div>

                {inspectedRole && !editRole && <section className="dag-selection-card">
                  <div className="dag-card-heading"><div><span className="dag-eyebrow">{inspectedRole.origin === "builtin" ? "内置角色" : "自定义角色"}</span><strong>{inspectedRole.name}</strong></div><span className="dag-status-pill is-neutral">{inspectedRole.defaults.access === "read_only" ? "只读" : "可写入"}</span></div>
                  <p>{inspectedRole.description || "这个角色还没有填写职责说明。"}</p>
                  <dl className="dag-fact-list">
                    <div><dt>写入边界</dt><dd>{ACCESS_EXPLANATIONS[inspectedRole.defaults.access]}</dd></div>
                    <div><dt>结果用途</dt><dd>{OUTPUT_EXPLANATIONS[inspectedRole.defaults.outputMode]}</dd></div>
                  </dl>
                  <details className="dag-disclosure"><summary>默认提示词</summary><pre>{inspectedRole.defaultPrompt || "尚未填写"}</pre></details>
                  <div className="dag-card-actions">
                    <button className="dag-button is-primary" type="button" onClick={() => addRole(inspectedRole)}><Plus size={14} /> 加入流程</button>
                    <button className="dag-button is-quiet" type="button" onClick={() => setEditRole(structuredClone(inspectedRole))}>编辑角色</button>
                    {inspectedRole.origin === "builtin" ? <button className="dag-button is-quiet" type="button" onClick={async () => {
                      const reset = await apiClient.resetDagRole(inspectedRole.roleId).catch(error => { setNotice(message(error)); return undefined; });
                      if (reset) setRoles(current => current.map(item => item.roleId === reset.roleId ? reset : item));
                    }}>恢复默认</button> : <button className="dag-button is-danger-quiet" type="button" onClick={async () => {
                      const deleted = await apiClient.deleteDagRole(inspectedRole.roleId).then(() => true).catch(error => { setNotice(message(error)); return false; });
                      if (deleted) { setRoles(current => current.filter(item => item.roleId !== inspectedRole.roleId)); setInspectedRoleId(undefined); }
                    }}>删除</button>}
                  </div>
                </section>}

                {editRole && <section className="dag-editor-card">
                  <div className="dag-card-heading"><div><span className="dag-eyebrow">角色配置</span><strong>{editRole.name || "新角色"}</strong></div><button className="dag-icon-button is-small" type="button" onClick={() => setEditRole(null)} aria-label="关闭角色编辑"><X size={14} /></button></div>
                  <DagField label="角色名称" wide><input value={editRole.name} onChange={event => setEditRole({ ...editRole, name: event.target.value })} placeholder="例如：性能审查工程师" /></DagField>
                  <DagField label="职责说明" wide><textarea value={editRole.description} onChange={event => setEditRole({ ...editRole, description: event.target.value })} placeholder="说明这个角色负责什么" /></DagField>
                  <DagField label="默认提示词" wide><textarea className="dag-prompt-area" value={editRole.defaultPrompt} onChange={event => setEditRole({ ...editRole, defaultPrompt: event.target.value })} placeholder="新增节点时使用的默认提示词" /></DagField>
                  <div className="dag-field-grid">
                    <div style={{ gridColumn: "1 / -1" }}>
                      <UnifiedModelPicker
                        compact
                        idPrefix={`dag-role-${editRole.roleId}`}
                        value={{
                          harnessId: editRole.defaults.harnessId,
                          modelSource: editRole.defaults.modelSource,
                          ...(editRole.defaults.sharedConnectionId ? { sharedConnectionId: editRole.defaults.sharedConnectionId } : {}),
                          modelId: editRole.defaults.modelId,
                        }}
                        onChange={(next) => setEditRole({
                          ...editRole,
                          defaults: {
                            ...editRole.defaults,
                            harnessId: next.harnessId,
                            modelSource: next.modelSource,
                            sharedConnectionId: next.modelSource === "creaone" ? next.sharedConnectionId : undefined,
                            modelId: next.modelId,
                          },
                        })}
                        harnesses={harnesses}
                        models={models}
                        connections={agentModelConnections}
                        engineLabel="默认引擎"
                        modelLabel="默认模型（自动携带来源与连接）"
                      />
                    </div>
                    <DagField label="默认权限"><Select value={editRole.defaults.access} onChange={event => setEditRole({ ...editRole, defaults: { ...editRole.defaults, access: event.target.value as DagRolePreset["defaults"]["access"] } })}><Select.Option value="read_only">只读</Select.Option><Select.Option value="serial_write">串行写</Select.Option><Select.Option value="worktree_write">隔离写</Select.Option></Select></DagField>
                    <DagField label="默认输出"><Select value={editRole.defaults.outputMode} onChange={event => setEditRole({ ...editRole, defaults: { ...editRole.defaults, outputMode: event.target.value as DagRolePreset["defaults"]["outputMode"] } })}><Select.Option value="text">普通结果</Select.Option><Select.Option value="assignments">分工</Select.Option><Select.Option value="review">审查</Select.Option></Select></DagField>
                  </div>
                  <button className="dag-button is-primary is-full" type="button" onClick={async () => {
                    try { const saved = await apiClient.saveDagRole(editRole); setRoles(current => [...current.filter(role => role.roleId !== saved.roleId), saved]); setInspectedRoleId(saved.roleId); setEditRole(null); }
                    catch (error) { setNotice(message(error)); }
                  }}><Save size={14} /> 保存角色</button>
                </section>}
              </>}

              {libraryTab === "modules" && <>
                <div className="dag-list-label">常用流程模块</div>
                <div className="dag-resource-list">
                  {modules.map(module => (
                    <div key={module.moduleId} className={`dag-resource-row ${inspectedModuleId === module.moduleId ? "is-selected" : ""}`}
                      draggable onDragStart={event => handleResourceDragStart(event, { kind: "module", moduleId: module.moduleId })}>
                      <button type="button" className="dag-resource-main" onClick={() => { setInspectedModuleId(module.moduleId); if (libraryScrollRef.current) libraryScrollRef.current.scrollTop = 0; }}>
                        <span className="dag-resource-icon"><Boxes size={15} /></span>
                        <span className="dag-resource-copy"><strong>{module.name}</strong><small>{module.nodes.length} 个节点 · {module.description || "流程模块"}</small></span>
                      </button>
                      <button type="button" className="dag-row-add" title={`插入${module.name}`} aria-label={`把${module.name}插入当前流程`} onClick={() => insertModule(module)}><Plus size={15} /></button>
                    </div>
                  ))}
                </div>
                {inspectedModule && <section className="dag-selection-card">
                  <div className="dag-card-heading"><div><span className="dag-eyebrow">{inspectedModule.origin === "builtin" ? "内置模块" : "自定义模块"}</span><strong>{inspectedModule.name}</strong></div>{inspectedModule.origin === "custom" && <button className="dag-button is-danger-quiet" type="button" onClick={async () => {
                    const deleted = await apiClient.deleteDagModule(inspectedModule.moduleId).then(() => true).catch(error => { setNotice(message(error)); return false; });
                    if (deleted) { setModules(current => current.filter(item => item.moduleId !== inspectedModule.moduleId)); setInspectedModuleId(undefined); }
                  }}>删除</button>}</div>
                  <p>{inspectedModule.description || "这个模块还没有填写用途说明。"}</p>
                  <dl className="dag-fact-list">
                    <div><dt>展开节点</dt><dd>{inspectedModule.nodes.map(node => node.title).join("、")}</dd></div>
                    <div><dt>共同要求</dt><dd>{inspectedModule.modulePrompt || "无"}</dd></div>
                    <div><dt>外部输入</dt><dd>{inspectedModule.ports?.inputs.join("、") || "无"}</dd></div>
                    <div><dt>外部输出</dt><dd>{inspectedModule.ports?.outputs.join("、") || "无"}</dd></div>
                  </dl>
                  <button className="dag-button is-primary is-full" type="button" onClick={() => insertModule(inspectedModule)}><Plus size={14} /> 展开到当前流程</button>
                </section>}
                <details className="dag-disclosure dag-module-builder">
                  <summary>把所选节点保存为模块</summary>
                  <DagField label="模块名称" wide><input value={moduleName} onChange={event => setModuleName(event.target.value)} placeholder="例如：前后端协作" /></DagField>
                  <DagField label="用途说明" wide><input value={moduleDescription} onChange={event => setModuleDescription(event.target.value)} placeholder="什么场景下复用" /></DagField>
                  <DagField label="模块共同要求" wide><textarea value={modulePrompt} onChange={event => setModulePrompt(event.target.value)} /></DagField>
                  <div className="dag-inline-actions"><button className="dag-button is-quiet" type="button" onClick={() => setModuleNodeIds(new Set(workflow.nodes.map(node => node.id)))}>全选</button><button className="dag-button is-quiet" type="button" onClick={() => setModuleNodeIds(new Set())}>清空</button></div>
                  <div className="dag-check-list">{workflow.nodes.map(node => <label key={node.id}><input type="checkbox" checked={moduleNodeIds.has(node.id)} onChange={event => setModuleNodeIds(current => { const next = new Set(current); if (event.target.checked) next.add(node.id); else next.delete(node.id); return next; })} /><span>{node.title}</span></label>)}</div>
                  <button className="dag-button is-quiet is-full" type="button" disabled={busy} onClick={() => void saveModule()}>保存模块{moduleNodeIds.size ? `（已选 ${moduleNodeIds.size} 项）` : ""}</button>
                </details>
              </>}
            </div>
          </div>
        </aside>

        <main className="dag-design-center">
          <div className="dag-canvas-toolbar">
            <div className="dag-canvas-tools-scroll" aria-label="画布创建与连接工具">
              <div className="dag-toolbar-group">
                <button className="dag-button is-quiet" type="button" onClick={() => addRole({ roleId: "blank", revision: 1, origin: "custom", name: "空白 Agent", description: "", defaultPrompt: "", defaults: { harnessId: "creaone-native", modelId: "", modelSource: "inherit", access: "read_only", outputMode: "text" } })}><Plus size={14} /> Agent</button>
                <button className="dag-button is-quiet" type="button" onClick={() => addControl("approval")}><Plus size={14} /> 人工确认</button>
                <button className="dag-button is-quiet" type="button" onClick={() => addControl("merge")}><Plus size={14} /> 合并</button>
              </div>
              <div className="dag-toolbar-group is-connector">
                <Select aria-label="连接起点" value={edgeFrom} onChange={event => setEdgeFrom(event.target.value)}><Select.Option value="">起点</Select.Option>{workflow.nodes.map(node => <Select.Option key={node.id} value={node.id}>{node.title}</Select.Option>)}</Select>
                <span aria-hidden="true">→</span>
                <Select aria-label="连接终点" value={edgeTo} onChange={event => setEdgeTo(event.target.value)}><Select.Option value="">终点</Select.Option>{workflow.nodes.map(node => <Select.Option key={node.id} value={node.id}>{node.title}</Select.Option>)}</Select>
                <button className="dag-button is-quiet" type="button" onClick={addEdge}>连接</button>
              </div>
            </div>
            <button className={`dag-button ${settingsOpen ? "is-active" : "is-quiet"}`} type="button" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(current => !current)}><Settings2 size={14} /> 流程设置</button>
          </div>

          {settingsOpen && <section className="dag-config-panel" aria-label="流程全局设置">
            <div className="dag-config-heading"><div><span className="dag-eyebrow">流程级配置</span><strong>触发、全局提示词与最终验证</strong></div><button className="dag-icon-button is-small" type="button" onClick={() => setSettingsOpen(false)} aria-label="收起流程设置"><X size={14} /></button></div>
            <div className="dag-config-grid">
              <DagField label="模板名称"><input value={workflow.name} onChange={event => setWorkflow({ ...workflow, name: event.target.value })} /></DagField>
              <DagField label="适用说明"><input value={workflow.description} onChange={event => setWorkflow({ ...workflow, description: event.target.value })} placeholder="这个流程适合处理什么" /></DagField>
              <DagField label="触发方式"><Select value={workflow.trigger.mode} onChange={event => setWorkflow({ ...workflow, trigger: { ...workflow.trigger, mode: event.target.value as DagTriggerMode } })}><Select.Option value="manual">A 手动</Select.Option><Select.Option value="recommend">B 智能推荐</Select.Option><Select.Option value="auto">C 自动</Select.Option></Select><small className="dag-field-help">{TRIGGER_EXPLANATIONS[workflow.trigger.mode]}</small></DagField>
              <DagField label="全局提示词" wide><textarea value={workflow.globalPrompt} onChange={event => setWorkflow({ ...workflow, globalPrompt: event.target.value })} placeholder="适用于流程中的所有 Agent" /></DagField>
              <DagField label="适合做什么"><input value={workflow.trigger.useWhen} onChange={event => setWorkflow({ ...workflow, trigger: { ...workflow.trigger, useWhen: event.target.value } })} /></DagField>
              <DagField label="自动触发包含词组"><textarea value={workflow.trigger.includeGroups.map(group => group.join(" + ")).join("\n")} onChange={event => setWorkflow({ ...workflow, trigger: { ...workflow.trigger, includeGroups: event.target.value.split("\n").map(line => line.split(/[+＋]/u).map(word => word.trim()).filter(Boolean)).filter(group => group.length) } })} placeholder="每行一组，组内用 +" /></DagField>
              <DagField label="排除词"><input value={workflow.trigger.excludePhrases.join(",")} onChange={event => setWorkflow({ ...workflow, trigger: { ...workflow.trigger, excludePhrases: event.target.value.split(",").map(value => value.trim()).filter(Boolean) } })} placeholder="逗号分隔" /></DagField>
              <DagField label="适用工作区 ID"><input value={workflow.trigger.workspaceIds.join(",")} onChange={event => setWorkflow({ ...workflow, trigger: { ...workflow.trigger, workspaceIds: event.target.value.split(",").map(value => value.trim()).filter(Boolean) } })} placeholder="留空不限" /></DagField>
            </div>
            <div className="dag-required-actions"><span>最终必需验证</span>{(["npm_ci", "npm_build", "npm_test", "compile", "test_class"] as const).map(action => <label key={action}><input type="checkbox" checked={workflow.requiredActions.includes(action)} onChange={event => setWorkflow({ ...workflow, requiredActions: event.target.checked ? [...workflow.requiredActions, action] : workflow.requiredActions.filter(item => item !== action) })} /><span>{action}</span></label>)}</div>
          </section>}

          {selectedEdge && <div className="dag-edge-selection" role="status">
            <Unlink2 size={14} />
            <span>已选中连线：<strong>{selectedEdgeFrom?.title ?? selectedEdge.from} → {selectedEdgeTo?.title ?? selectedEdge.to}</strong>{highlightedEdgeIds.has(selectedEdge.id) ? " · 参与环路冲突" : ""}</span>
            <button type="button" onClick={() => disconnectEdge(selectedEdge.id)}>断开连接</button>
          </div>}

          <div
            className={`dag-canvas-viewport ${isOverviewZoom ? "is-overview" : ""} ${canvasPanning ? "is-panning" : ""} ${spacePanMode ? "is-space-pan" : ""} ${connecting ? "is-connecting" : ""} ${canvasDropActive ? "is-drop-active" : ""}`}
            ref={canvasViewportRef}
            style={{
              backgroundPosition: `${DAG_STAGE_OFFSET.x + pan.x}px ${DAG_STAGE_OFFSET.y + pan.y}px`,
              backgroundSize: `${Math.max(12, 18 * zoom)}px ${Math.max(12, 18 * zoom)}px`,
            }}
            onPointerDown={handleCanvasViewportPointerDown}
            onPointerMove={handleCanvasViewportPointerMove}
            onPointerUp={event => endCanvasGesture(event, false)}
            onPointerCancel={event => endCanvasGesture(event, true)}
            onDragOver={handleCanvasDragOver}
            onDragLeave={handleCanvasDragLeave}
            onDrop={handleCanvasDrop}
          >
            <div className="dag-canvas-stage" style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}>
              <div className="dag-canvas-surface" ref={canvasSurfaceRef} style={{ width: canvasWidth, height: canvasHeight, transform: `scale(${zoom})` }}>
                <svg className="dag-edge-layer" width={canvasWidth} height={canvasHeight} aria-hidden="true">
                  <defs>
                    <marker id="dag-arrow" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" /></marker>
                    <marker id="dag-arrow-selected" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" /></marker>
                    <marker id="dag-arrow-conflict" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" /></marker>
                    <marker id="dag-arrow-rework" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" /></marker>
                  </defs>
                  {workflow.edges.map(edge => {
                    const from = workflow.nodes.find(node => node.id === edge.from);
                    const to = workflow.nodes.find(node => node.id === edge.to);
                    if (!from || !to) return null;
                    const { path } = connectorGeometry(from, to);
                    const isSelected = selectedEdgeId === edge.id;
                    const isConflict = highlightedEdgeIds.has(edge.id);
                    const isHovered = hoveredEdgeId === edge.id;
                    const markerEnd = isConflict
                      ? "url(#dag-arrow-conflict)"
                      : isSelected || isHovered
                        ? "url(#dag-arrow-selected)"
                        : "url(#dag-arrow)";
                    return <g key={edge.id}>
                      <path
                        className="dag-edge-hit"
                        d={path}
                        onPointerEnter={() => setHoveredEdgeId(edge.id)}
                        onPointerLeave={() => setHoveredEdgeId(current => current === edge.id ? null : current)}
                        onClick={() => setSelectedEdgeId(edge.id)}
                      />
                      <path
                        className={`dag-edge ${isSelected ? "is-selected" : ""} ${isConflict ? "is-conflict" : ""} ${isHovered ? "is-hovered" : ""}`}
                        d={path}
                        markerEnd={markerEnd}
                      />
                    </g>;
                  })}
                  {workflow.reworkRules.map(rule => {
                    const from = workflow.nodes.find(node => node.id === rule.from);
                    const to = workflow.nodes.find(node => node.id === rule.to);
                    return from && to ? <path key={rule.id} className="dag-edge is-rework" d={connectorPath(from, to)} markerEnd="url(#dag-arrow-rework)" /> : null;
                  })}
                </svg>

                {workflow.nodes.map(node => {
                  const incoming = workflow.edges.filter(edge => edge.to === node.id).length;
                  const outgoing = workflow.edges.filter(edge => edge.from === node.id).length;
                  const role = node.roleRef ? roles.find(item => item.roleId === node.roleRef?.roleId) : undefined;
                  const isConnectSource = connecting?.sourceNodeId === node.id;
                  const isSnapTarget = connecting?.targetNodeId === node.id;
                  const snapEvaluation = isSnapTarget && connecting
                    ? evaluateConnection(
                        connecting.side === "out" ? connecting.sourceNodeId : node.id,
                        connecting.side === "out" ? node.id : connecting.sourceNodeId,
                      )
                    : null;
                  const targetStateClass = isSnapTarget
                    ? (snapEvaluation?.ok ? "is-connect-target-valid" : "is-connect-target-invalid")
                    : "";
                  const inputPortCandidate = Boolean(connecting && connecting.side === "out" && connecting.sourceNodeId !== node.id);
                  const outputPortCandidate = Boolean(connecting && connecting.side === "in" && connecting.sourceNodeId !== node.id);
                  return <article
                    key={node.id}
                    className={`dag-node ${node.id === selectedNodeId ? "is-selected" : ""} ${moduleNodeIds.has(node.id) ? "is-module-selected" : ""} ${draggingNodeId === node.id ? "is-dragging" : ""} ${isConnectSource ? "is-connect-source" : ""} ${targetStateClass} is-${node.kind}`}
                    data-access={node.access}
                    data-node-id={node.id}
                    title={node.title}
                    style={{ left: node.x, top: node.y }}
                    onPointerDown={event => handleNodePointerDown(event, node)}
                  >
                    <button
                      type="button"
                      className={`dag-port is-input ${inputPortCandidate ? "is-candidate" : ""} ${isConnectSource && connecting?.side === "in" ? "is-active" : ""} ${isSnapTarget && connecting?.side === "out" ? (snapEvaluation?.ok ? "is-valid" : "is-invalid") : ""}`}
                      data-port="in"
                      data-node-id={node.id}
                      aria-label={`连接到 ${node.title} 的输入`}
                      title="输入端口：接收连线或从此反向拖出"
                      onPointerDown={event => handlePortPointerDown(event, node, "in")}
                    />
                    <button className="dag-node-main" type="button" aria-pressed={node.id === selectedNodeId} onClick={event => {
                      if (dragMovedRef.current) { dragMovedRef.current = false; return; }
                      setSelectedNodeId(node.id);
                      toggleInspector(true);
                      if (event.shiftKey) setModuleNodeIds(current => { const next = new Set(current); if (next.has(node.id)) next.delete(node.id); else next.add(node.id); return next; });
                    }} title={node.kind === "agent" ? "按住拖动移动节点，点击查看配置" : "按住拖动移动控制节点，点击查看配置"}>
                      <span className="dag-node-icon" aria-hidden="true">{node.kind === "agent" ? (role?.name || node.title).slice(0, 1) : node.kind === "approval" ? "门" : "合"}</span>
                      <span className="dag-node-copy"><strong>{node.title}</strong><small>{node.kind === "agent" ? `${node.harnessId} · ${node.access === "read_only" ? "只读" : node.access === "serial_write" ? "串行写" : "隔离写"}` : node.kind === "approval" ? "等待人工确认" : "汇总并核对改动"}</small></span>
                      <span className={`dag-node-state ${node.kind === "agent" ? (node.access === "read_only" ? "is-read" : "is-write") : "is-control"}`}>{node.kind === "agent" ? (node.outputMode === "review" ? "审查" : node.outputMode === "assignments" ? "分工" : "执行") : node.kind === "approval" ? "人工" : "合并"}</span>
                    </button>
                    <div className="dag-node-meta">
                      <span>上游 {incoming}</span>
                      <span>下游 {outgoing}</span>
                      <span className="dag-node-grip" aria-hidden="true" title="按住节点任意位置即可拖动"><span /><span /><span /><span /><span /><span /></span>
                    </div>
                    <button
                      type="button"
                      className={`dag-port is-output ${outputPortCandidate ? "is-candidate" : ""} ${isConnectSource && connecting?.side === "out" ? "is-active" : ""} ${isSnapTarget && connecting?.side === "in" ? (snapEvaluation?.ok ? "is-valid" : "is-invalid") : ""}`}
                      data-port="out"
                      data-node-id={node.id}
                      aria-label={`从 ${node.title} 拖出连线`}
                      title="输出端口：按住拖到目标节点连线，或点击后点选目标"
                      onPointerDown={event => handlePortPointerDown(event, node, "out")}
                    />
                  </article>;
                })}

                {workflow.edges.map(edge => {
                  if (edge.id !== hoveredEdgeId && edge.id !== selectedEdgeId) return null;
                  const from = workflow.nodes.find(node => node.id === edge.from);
                  const to = workflow.nodes.find(node => node.id === edge.to);
                  if (!from || !to) return null;
                  const { midX, midY } = connectorGeometry(from, to);
                  return (
                    <button
                      key={`disconnect-${edge.id}`}
                      type="button"
                      className="dag-edge-disconnect"
                      style={{ left: midX, top: midY }}
                      aria-label={`断开 ${from.title} 到 ${to.title} 的连线`}
                      title="断开连线"
                      onPointerEnter={() => setHoveredEdgeId(edge.id)}
                      onPointerLeave={() => setHoveredEdgeId(current => current === edge.id ? null : current)}
                      onClick={event => {
                        event.stopPropagation();
                        disconnectEdge(edge.id);
                      }}
                    >
                      <X size={12} />
                    </button>
                  );
                })}

                {connecting && (() => {
                  const sourceNode = workflow.nodes.find(node => node.id === connecting.sourceNodeId);
                  if (!sourceNode) return null;
                  const targetNode = connecting.targetNodeId
                    ? workflow.nodes.find(node => node.id === connecting.targetNodeId)
                    : undefined;
                  const startPos = getDagPortPosition(sourceNode, connecting.side);
                  const endPos = targetNode
                    ? getDagPortPosition(targetNode, connecting.side === "out" ? "in" : "out")
                    : connecting.cursor;
                  const fromPoint = connecting.side === "out" ? startPos : endPos;
                  const toPoint = connecting.side === "out" ? endPos : startPos;
                  const previewGeom = buildDagConnectorGeometry(fromPoint.x, fromPoint.y, toPoint.x, toPoint.y);
                  const check = targetNode
                    ? evaluateConnection(
                        connecting.side === "out" ? sourceNode.id : targetNode.id,
                        connecting.side === "out" ? targetNode.id : sourceNode.id,
                      )
                    : null;
                  const isInvalid = Boolean(check && !check.ok);
                  const isSnapped = Boolean(check && check.ok);
                  return (
                    <>
                      <svg className="dag-edge-preview-layer" width={canvasWidth} height={canvasHeight} aria-hidden="true">
                        <defs>
                          <marker id="dag-arrow-preview" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" /></marker>
                          <marker id="dag-arrow-preview-invalid" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" /></marker>
                        </defs>
                        <path
                          className={`dag-edge-preview ${isSnapped ? "is-snapped" : ""} ${isInvalid ? "is-invalid" : ""}`}
                          d={previewGeom.path}
                          markerEnd={isInvalid ? "url(#dag-arrow-preview-invalid)" : "url(#dag-arrow-preview)"}
                        />
                      </svg>
                      {targetNode && (
                        <div
                          className={`dag-connect-badge ${isInvalid ? "is-invalid" : "is-valid"}`}
                          style={{ left: endPos.x, top: endPos.y - 26 }}
                        >
                          {isInvalid && check && !check.ok ? check.shortReason : "松手连接"}
                        </div>
                      )}
                    </>
                  );
                })()}

                {!workflow.nodes.length && <div className="dag-canvas-empty"><Workflow size={28} /><strong>画布还是空的</strong><span>从左侧拖入角色，或点击上方按钮新建 Agent。</span></div>}
              </div>
            </div>
            <div className="dag-canvas-hint">拖动画布空白处平移 · 滚轮缩放 · 拖动卡片移动 · 从右侧圆点拖出连线 · 选中连线按 Delete 断开</div>
            {minimapProjection && (
              <div className="dag-minimap" aria-label="画布小地图，点击或拖动跳转位置">
                <svg
                  viewBox={`0 0 ${minimapProjection.width} ${minimapProjection.height}`}
                  role="img"
                  aria-label="流程缩略图与当前视口"
                  onPointerDown={event => {
                    event.stopPropagation();
                    minimapDragRef.current = event.pointerId;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    panToMinimapEvent(event);
                  }}
                  onPointerMove={event => {
                    if (minimapDragRef.current !== event.pointerId) return;
                    event.stopPropagation();
                    panToMinimapEvent(event);
                  }}
                  onPointerUp={event => {
                    if (minimapDragRef.current === event.pointerId) minimapDragRef.current = null;
                  }}
                  onPointerCancel={() => { minimapDragRef.current = null; }}
                >
                  {minimapProjection.nodes.map(item => (
                    <rect
                      key={item.id}
                      className={`dag-minimap-node${item.id === selectedNodeId ? " is-selected" : ""}`}
                      x={item.x}
                      y={item.y}
                      width={item.width}
                      height={item.height}
                      rx={2}
                    />
                  ))}
                  <rect
                    className="dag-minimap-viewport"
                    x={minimapProjection.viewport.x}
                    y={minimapProjection.viewport.y}
                    width={minimapProjection.viewport.width}
                    height={minimapProjection.viewport.height}
                    rx={2}
                  />
                </svg>
              </div>
            )}
          </div>

          {!validation.ok && showValidationDetails && <section className="dag-validation-panel" role="alert" aria-label="编排校验问题">
            <div className="dag-validation-panel-heading">
              <strong>{validation.issues.length} 个结构问题需要处理</strong>
              <button type="button" onClick={() => setShowValidationDetails(false)}>收起</button>
            </div>
            <div className="dag-validation-list">
              {validation.issues.map((issue, index) => <button key={`${validationIssueKey(issue)}-${index}`} type="button"
                onClick={() => {
                  if (issue.nodeId) {
                    setSelectedNodeId(issue.nodeId);
                    toggleInspector(true);
                  }
                  if (issue.edgeId) setSelectedEdgeId(issue.edgeId);
                }}>
                <AlertCircle size={14} /><span>{issue.message}</span>
              </button>)}
            </div>
          </section>}

          <footer className="dag-canvas-footer">
            <div className={`dag-validation-pill ${validation.ok ? "is-valid" : "is-invalid"}`} role={validation.ok ? "status" : "alert"}>
              {validation.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
              <span>{validation.ok ? dirty || !record ? "校验通过，保存后可启动" : "结构校验通过，可启动" : `${validation.issues.length} 个问题需要处理`}</span>
              {!validation.ok && <button type="button" onClick={() => setShowValidationDetails(current => !current)}>
                {showValidationDetails ? "收起原因" : "查看完整原因"}
              </button>}
            </div>
            <div className="dag-zoom-controls" aria-label="画布缩放">
              <button type="button" className="dag-focus-node" disabled={!selectedNode} onClick={focusNode}
                aria-label="聚焦所选节点" title="以 100% 显示所选节点"><Focus size={14} />聚焦节点</button>
              <button type="button" aria-label="缩小画布" onClick={() => adjustZoom(-0.1)}><Minus size={14} /></button>
              <span>{Math.round(zoom * 100)}%</span>
              <button type="button" aria-label="放大画布" onClick={() => adjustZoom(+0.1)}><Plus size={14} /></button>
              <button type="button" className="dag-zoom-actual" onClick={resetZoomToActual}
                aria-label="真实比例" title="按 100% 真实比例显示">1:1</button>
              <button type="button" aria-label="适应画布" title="返回全图" onClick={() => fitCanvas()}><Maximize2 size={14} /></button>
            </div>
          </footer>
        </main>

        <aside className="dag-inspector" id="dag-design-inspector" aria-label="节点检查器">
          <div className="dag-inspector-scroll">
            {selectedNode ? <>
              <div className="dag-pane-heading is-inspector">
                <div><span className="dag-eyebrow">节点检查器</span><strong>{selectedNode.title}</strong></div>
                <span className="dag-status-pill is-neutral">{selectedNode.kind === "agent" ? (selectedNode.roleRef ? selectedRole?.origin === "builtin" ? "内置角色" : "流程角色" : "自定义 Agent") : selectedNode.kind === "approval" ? "人工控制" : "合并控制"}</span>
              </div>
              <section className="dag-inspection-summary">
                {selectedNode.kind === "agent" ? <>
                  <p>{selectedRole?.description?.trim() || (selectedNode.roleRef ? "该角色来自已保存的角色库，当前没有填写职责说明。" : "这是直接加入画布的自定义 Agent，职责由当前节点提示词决定。")}</p>
                  <dl className="dag-fact-list">
                    <div><dt>写入边界</dt><dd>{ACCESS_EXPLANATIONS[selectedNode.access]}</dd></div>
                    <div><dt>结果用途</dt><dd>{OUTPUT_EXPLANATIONS[selectedNode.outputMode]}</dd></div>
                    <div><dt>上游输入</dt><dd>{workflow.edges.filter(edge => edge.to === selectedNode.id).map(edge => workflow.nodes.find(node => node.id === edge.from)?.title ?? edge.from).join("、") || "直接从本次任务取得输入"}</dd></div>
                    <div><dt>下游接收</dt><dd>{workflow.edges.filter(edge => edge.from === selectedNode.id).map(edge => workflow.nodes.find(node => node.id === edge.to)?.title ?? edge.to).join("、") || "尚未连接"}</dd></div>
                  </dl>
                  {selectedRole && <details className="dag-disclosure"><summary>角色默认提示词</summary><p className="dag-disclosure-note">当前节点可独立修改，实际执行以节点提示词为准。</p><pre>{selectedRole.defaultPrompt}</pre></details>}
                </> : selectedNode.kind === "approval" ? <>
                  <p>流程会在这里暂停并等待你确认。系统不会代替你批准，只有你放行后下游才会继续。</p>
                  <dl className="dag-fact-list"><div><dt>确认说明</dt><dd>{selectedNode.approvalMessage || "未填写补充说明"}</dd></div><div><dt>上游输入</dt><dd>{workflow.edges.filter(edge => edge.to === selectedNode.id).map(edge => workflow.nodes.find(node => node.id === edge.from)?.title ?? edge.from).join("、") || "尚未连接"}</dd></div></dl>
                </> : <>
                  <p>合并节点收集上游隔离写入的结果，并把改动应用到主工作区。多路改动冲突时会暂停，等待人工处理后显式重试。</p>
                  <dl className="dag-fact-list"><div><dt>上游输入</dt><dd>{workflow.edges.filter(edge => edge.to === selectedNode.id).map(edge => workflow.nodes.find(node => node.id === edge.from)?.title ?? edge.from).join("、") || "尚未连接"}</dd></div><div><dt>下游接收</dt><dd>{workflow.edges.filter(edge => edge.from === selectedNode.id).map(edge => workflow.nodes.find(node => node.id === edge.to)?.title ?? edge.to).join("、") || "尚未连接"}</dd></div></dl>
                </>}
              </section>

              <section className="dag-form-section">
                <div className="dag-section-title"><span>基础设置</span></div>
                <DagField label="节点名称" wide><input value={selectedNode.title} onChange={event => patchNode(selectedNode.id, { title: event.target.value })} /></DagField>
                {selectedNode.kind === "agent" && <>
                  <div className="dag-field-grid">
                    <div style={{ gridColumn: "1 / -1" }}>
                      <UnifiedModelPicker
                        compact
                        showReasoning
                        idPrefix={`dag-node-${selectedNode.id}`}
                        value={{
                          harnessId: selectedNode.harnessId,
                          modelSource: selectedNode.modelSource,
                          ...(selectedNode.sharedConnectionId ? { sharedConnectionId: selectedNode.sharedConnectionId } : {}),
                          modelId: selectedNode.modelId,
                          reasoning: selectedNode.reasoning ?? "auto",
                        }}
                        onChange={(next) => patchNode(selectedNode.id, {
                          harnessId: next.harnessId,
                          modelSource: next.modelSource,
                          sharedConnectionId: next.modelSource === "creaone" ? next.sharedConnectionId : undefined,
                          modelId: next.modelId,
                          reasoning: next.reasoning && next.reasoning !== "auto" ? next.reasoning : undefined,
                        })}
                        harnesses={harnesses}
                        models={models}
                        connections={agentModelConnections}
                        engineLabel="执行引擎"
                        modelLabel="模型（自动携带来源与连接）"
                        reasoningLabel="推理强度"
                      />
                    </div>
                    <DagField label="文件权限"><Select value={selectedNode.access} onChange={event => patchNode(selectedNode.id, { access: event.target.value as DagNode["access"] })}><Select.Option value="read_only">只读</Select.Option><Select.Option value="serial_write">串行写入</Select.Option><Select.Option value="worktree_write">隔离写入</Select.Option></Select></DagField>
                    <DagField label="输出方式"><Select value={selectedNode.outputMode} onChange={event => patchNode(selectedNode.id, { outputMode: event.target.value as DagNode["outputMode"] })}><Select.Option value="text">普通结果</Select.Option><Select.Option value="assignments">结构化分工</Select.Option><Select.Option value="review">结构化审查</Select.Option></Select></DagField>
                  </div>
                </>}
              </section>

              {selectedNode.kind === "agent" && <section className="dag-form-section">
                <div className="dag-section-title"><span>提示词与输出</span><small>角色默认值不会覆盖这里的节点配置</small></div>
                <DagField label="模块要求" wide><textarea value={selectedNode.modulePrompt} onChange={event => patchNode(selectedNode.id, { modulePrompt: event.target.value })} /></DagField>
                <DagField label="节点提示词" wide><textarea className="dag-prompt-area is-tall" value={selectedNode.prompt} onChange={event => patchNode(selectedNode.id, { prompt: event.target.value })} /></DagField>
                <DagField label="输出格式" wide><input value={selectedNode.outputFormat} onChange={event => patchNode(selectedNode.id, { outputFormat: event.target.value })} /></DagField>
                <DagField label="分工目标节点 ID" wide><input value={selectedNode.assignmentTargets.join(",")} onChange={event => patchNode(selectedNode.id, { assignmentTargets: event.target.value.split(",").map(value => value.trim()).filter(Boolean) })} placeholder="用逗号分隔" /></DagField>
                {selectedNode.outputMode === "review" && <div className="dag-rework-editor">
                  <div className="dag-section-title"><span>未通过时允许返工</span><small>自动返工受目标与次数限制</small></div>
                  {workflow.reworkRules.filter(rule => rule.from === selectedNode.id).map(rule => <div key={rule.id} className="dag-rework-row">
                    <Select aria-label="返工目标" value={rule.to} onChange={event => patchReworkRule(rule.id, { to: event.target.value })}>{validation.ancestors[selectedNode.id]?.map(nodeId => workflow.nodes.find(node => node.id === nodeId)).filter((node): node is DagNode => Boolean(node && node.kind === "agent" && node.access !== "read_only")).map(node => <Select.Option key={node.id} value={node.id}>{node.title}</Select.Option>)}</Select>
                    <input aria-label="最大返工次数" type="number" min={1} max={10} value={rule.maxReturns} onChange={event => patchReworkRule(rule.id, { maxReturns: Math.max(1, Math.min(10, Number(event.target.value) || 1)) })} />
                    <button className="dag-icon-button is-small is-danger" type="button" aria-label={`删除返工规则 ${rule.label}`} onClick={() => setWorkflow({ ...workflow, reworkRules: workflow.reworkRules.filter(item => item.id !== rule.id) })}><X size={14} /></button>
                  </div>)}
                  {(() => {
                    const used = new Set(workflow.reworkRules.filter(rule => rule.from === selectedNode.id).map(rule => rule.to));
                    const target = (validation.ancestors[selectedNode.id] ?? []).find(nodeId => !used.has(nodeId) && workflow.nodes.some(node => node.id === nodeId && node.kind === "agent" && node.access !== "read_only"));
                    return target ? <button className="dag-button is-quiet is-full" type="button" onClick={() => addReworkRule(selectedNode.id, target)}><Plus size={14} /> 指定返工目标</button> : <small className="dag-field-help">没有其他可写入的上游节点可添加。</small>;
                  })()}
                </div>}
              </section>}

              {selectedNode.kind === "approval" && <section className="dag-form-section"><DagField label="确认说明" wide><textarea value={selectedNode.approvalMessage} onChange={event => patchNode(selectedNode.id, { approvalMessage: event.target.value })} /></DagField></section>}

              <section className="dag-form-section">
                <div className="dag-section-title"><span>画布位置</span></div>
                <div className="dag-field-grid"><DagField label="X"><input type="number" value={selectedNode.x} onChange={event => patchNode(selectedNode.id, { x: Number(event.target.value) })} /></DagField><DagField label="Y"><input type="number" value={selectedNode.y} onChange={event => patchNode(selectedNode.id, { y: Number(event.target.value) })} /></DagField></div>
                <div className="dag-inline-actions"><button className="dag-button is-quiet" type="button" onClick={() => duplicateNode(selectedNode.id)}>复制节点</button><button className="dag-button is-danger-quiet" type="button" onClick={() => removeNode(selectedNode.id)}>删除节点</button></div>
              </section>

              {preview && <details className="dag-preview-card" open>
                <summary><span><CheckCircle2 size={15} /> 执行预检</span><code>{preview.executionHash.slice(0, 12)}…</code></summary>
                <p><strong>调度顺序</strong>{preview.plan.map(item => `${item.title}（第 ${item.level + 1} 层）`).join(" → ")}</p>
                <p><strong>可并行</strong>{preview.parallelGroups.filter(group => group.length > 1).map(group => group.map(id => workflow.nodes.find(node => node.id === id)?.title ?? id).join(" + ")).join("；") || "无"}</p>
                <details className="dag-disclosure"><summary>查看每个 Agent 的输入预览</summary><p className="dag-disclosure-note">上游结果运行时才会填入，以下为当前可确定的输入。</p>{preview.inputs.map(input => <details key={input.nodeId} className="dag-input-preview"><summary><strong>{input.title}</strong><span>{input.characters} 字符{input.overflowed ? " · 内容超限" : input.truncated ? " · 上游背景已裁剪" : ""}</span></summary>{input.overflowed && <p role="alert">全局要求、节点提示词、本次任务和验收必要内容超过单次输入上限，请先精简再启动。</p>}<pre>{input.prompt}</pre></details>)}</details>
              </details>}
            </> : <div className="dag-inspector-empty"><Settings2 size={26} /><strong>选择一个节点</strong><span>在画布中点击节点，查看职责、提示词和连接关系。</span></div>}
          </div>

          <div className="dag-task-dock">
            <div className="dag-task-dock-heading"><strong>本次任务</strong><span>只作用于本次运行，不写回模板</span></div>
            <textarea value={task} onChange={event => setTask(event.target.value)} placeholder="描述这次要完成的任务、范围与验收标准" />
            {preview && <section className={`dag-preflight-card ${preview.ok ? "is-ready" : "is-blocked"}`} aria-label="试运行预检结果">
              <div className="dag-preflight-heading">
                {preview.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
                <strong>{preview.ok ? `预检通过，${preview.plan.length} 个节点可执行` : "预检未通过，暂不能启动"}</strong>
                <code>{preview.executionHash.slice(0, 10)}…</code>
              </div>
              {preview.issues.map((issue, index) => <p key={`${issue.code}-${index}`}><span>{issue.message}</span></p>)}
              {preview.blockers.map(blocker => <div key={`${blocker.nodeId}-${blocker.code}`} className="dag-preflight-blocker">
                <span><strong>{blocker.nodeTitle}</strong>{blocker.message.replace(`${blocker.nodeTitle} `, "")}</span>
                <div style={{ display: "flex", gap: 6 }}>
                  <button type="button" onClick={() => { setSelectedNodeId(blocker.nodeId); toggleInspector(true); }}>定位节点</button>
                  <button type="button" onClick={() => openPreflightSettings(blocker.settingsTab)}>
                    {blocker.settingsTab === "models" ? "前往模型服务" : "检查 Agent 引擎"}
                  </button>
                </div>
              </div>)}
              {preview.warnings?.map(warning => <p key={`${warning.nodeId}-${warning.code}`} className="dag-preflight-note" style={{ color: "var(--amber, #b76e00)" }}>
                <span>⚠ {warning.message}</span>
              </p>)}
              {preview.ok && !preview.warnings?.length && <p className="dag-preflight-note">模型与引擎已就绪；输入预览可在右侧节点检查器查看。</p>}
            </section>}
            <div className="dag-dock-primary">
              <button className="dag-button is-primary" type="button" disabled={busy || dirty || !record || !task.trim() || !validation.ok || preview?.ok === false} onClick={() => void start(false)}><Play size={14} fill="currentColor" /> 启动</button>
              <button className="dag-button is-quiet" type="button" disabled={busy || dirty || !record || !task.trim() || !validation.ok || preview?.ok === false} onClick={() => void start(true)}>加入队列</button>
            </div>
            <div className="dag-dock-secondary">
              <button type="button" disabled={busy || !validation.ok} onClick={() => void save(false)}>保存新版本</button>
              <button type="button" disabled={busy || !validation.ok} onClick={() => void save(true)}>另存模板</button>
              <button type="button" disabled={previewBusy || !validation.ok} onClick={() => void runPreview()}>{previewBusy ? "预检中…" : "试运行预检"}</button>
            </div>
          </div>
        </aside>
      </div>
    ) : (
      <div className="dag-run-layout">
        <aside className="dag-run-list-pane" aria-label="运行记录">
          <div className="dag-pane-heading"><div><span className="dag-eyebrow">本次会话</span><strong>运行记录</strong></div><button className="dag-icon-button is-small" type="button" onClick={() => void refreshRuns()} aria-label="刷新运行记录"><RefreshCw size={14} /></button></div>
          <div className="dag-run-list">
            {runs.map(run => <button key={run.id} type="button" className={`dag-run-item ${run.id === selectedRunId ? "is-selected" : ""} is-${run.status}`} onClick={() => setSelectedRunId(run.id)}>
              <span className={`dag-run-state-dot is-${run.status}`} />
              <span><strong>{run.workflow.name}</strong><small>{RUN_STATUS_LABELS[run.status] ?? run.status} · v{run.graphRevision}</small></span>
              <ChevronRight size={14} />
            </button>)}
            {!runs.length && <div className="dag-inline-empty"><Play size={22} /><span>还没有运行记录</span><small>完成一次手动启动后，会在这里持续更新状态。</small></div>}
          </div>
        </aside>

        {selectedRun ? <>
          <main className="dag-run-center">
            <div className="dag-run-heading">
              <div className="dag-run-title"><div><span className="dag-eyebrow">运行版本 v{selectedRun.graphRevision}</span><h2>{selectedRun.workflow.name}</h2></div><span className={`dag-status-pill is-${selectedRun.status}`}>{RUN_STATUS_LABELS[selectedRun.status] ?? selectedRun.status}</span></div>
              <p>{selectedRun.prompt}</p>
              <div className="dag-run-actions">
                <button className="dag-button is-quiet" type="button" disabled={evidenceBusy} onClick={async () => {
                  setEvidenceBusy(true);
                  try { setEvidence(await apiClient.getDagEvidence(selectedRun.id)); }
                  catch (error) { setNotice(message(error)); }
                  finally { setEvidenceBusy(false); }
                }}>{evidenceBusy ? <RefreshCw size={14} className="is-spinning" /> : <Workflow size={14} />} {evidence?.runId === selectedRun.id ? "刷新完整 Diff" : "加载完整 Diff"}</button>
                <button className="dag-button is-danger-quiet" type="button" disabled={busy || selectedRun.status === "completed" || selectedRun.status === "cancelled"} onClick={async () => { await apiClient.abortDagRun(selectedRun.id).catch(error => setNotice(message(error))); await refreshRuns(); }}><StopCircle size={14} /> 停止运行</button>
              </div>
            </div>
            {awaitingApprovalNodes.length > 0 && <section className="dag-approval-attention" role="status">
              <span className="dag-approval-attention-icon"><AlertCircle size={16} /></span>
              <div><strong>等待人工确认</strong><small>{awaitingApprovalNodes.map(node => node.title).join("、")}需要你批准后继续</small></div>
              <button className="dag-button is-approval" type="button" onClick={() => selectRunNode(awaitingApprovalNodes[0].id, true)}>查看待审批 <ChevronRight size={14} /></button>
            </section>}
            {selectedRun.error && <div className="dag-run-banner is-error" role="alert"><AlertCircle size={16} /><span>{selectedRun.error}</span></div>}
            <div
              className={`dag-run-canvas-viewport ${runCanvasPanning ? "is-panning" : ""}`}
              ref={runCanvasViewportRef}
              onPointerDown={handleRunViewportPointerDown}
              onPointerMove={handleRunViewportPointerMove}
              onPointerUp={endRunViewportPan}
              onPointerCancel={endRunViewportPan}
            >
              <div className="dag-run-canvas-surface" style={{ width: runCanvasWidth, height: runCanvasHeight }}>
                <svg className="dag-edge-layer" width={runCanvasWidth} height={runCanvasHeight} aria-hidden="true"><defs><marker id="dag-run-arrow" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" /></marker><marker id="dag-run-arrow-idle" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M0,0 L9,4.5 L0,9 z" /></marker></defs>{selectedRun.workflow.edges.map(edge => {
                  const from = runDisplayById.get(edge.from);
                  const to = runDisplayById.get(edge.to);
                  const active = selectedRun.state.nodes[edge.from]?.status === "completed";
                  return from && to ? <path key={edge.id} className={`dag-edge ${active ? "is-active" : ""}`} d={connectorPath(from, to)} markerEnd={active ? "url(#dag-run-arrow)" : "url(#dag-run-arrow-idle)"} /> : null;
                })}</svg>
                {runDisplayNodes.map(node => {
                  const state = selectedRun.state.nodes[node.id];
                  const status = state?.status ?? "idle";
                  return <button key={node.id} type="button" data-run-node-id={node.id} className={`dag-run-node ${selectedRunNodeId === node.id ? "is-selected" : ""} is-${status}`} style={{ left: node.x, top: node.y }} onClick={() => selectRunNode(node.id)}>
                    <span className="dag-run-node-icon">{status === "completed" ? <CheckCircle2 size={17} /> : status === "failed" || status === "blocked" ? <AlertCircle size={17} /> : status === "running" ? <RefreshCw size={17} className="is-spinning" /> : status === "awaiting_approval" ? "门" : node.kind === "merge" ? "合" : (node.title || "A").slice(0, 1)}</span>
                    <span className="dag-run-node-copy"><strong>{node.title}</strong><small>{NODE_STATUS_LABELS[status] ?? status}{node.kind === "agent" ? ` · ${node.access === "read_only" ? "只读" : "写入"}` : ""}</small></span>
                  </button>;
                })}
              </div>
            </div>
          </main>

          <aside className="dag-run-inspector" id="dag-run-inspector" aria-label="运行节点检查器">
            <div className="dag-run-inspector-scroll">
              {recovery?.nodes.length ? <section className="dag-recovery-card">
                <div className="dag-card-heading"><div><span className="dag-eyebrow">恢复核对</span><strong>需要你确认后再继续</strong></div><AlertCircle size={18} /></div>
                <p>系统不会自动重派。请核对以下证据后，在对应节点选择人工决定或显式重试。</p>
                {recovery.nodes.map(node => <div key={node.nodeId} className="dag-recovery-item"><strong>{node.title}</strong><span>{NODE_STATUS_LABELS[node.status] ?? node.status} · {node.action === "review_approval" ? "重新核对审批" : "需要显式重试"}</span><dl><div><dt>任务</dt><dd>{node.evidence.taskStatus ?? "未派发"}</dd></div><div><dt>独立工作树</dt><dd>{node.evidence.hasWorktree ? "有" : "无"}</dd></div><div><dt>合并完成</dt><dd>{node.evidence.merged ? "是" : "否"}</dd></div></dl>{node.evidence.inputDigest && <code>输入摘要 {node.evidence.inputDigest.slice(0, 16)}…</code>}</div>)}
              </section> : null}

              {selectedRunNode ? (() => {
                const node = selectedRunNode;
                const state = selectedRun.state.nodes[node.id];
                const attempt = state?.attempts.at(-1);
                const nodeEvidence = evidence?.runId === selectedRun.id ? evidence.nodes.find(item => item.nodeId === node.id) : undefined;
                const waitingParents = selectedRun.workflow.edges.filter(edge => edge.to === node.id && selectedRun.state.nodes[edge.from]?.status !== "completed").map(edge => edge.from);
                const upstream = validation.ancestors[node.id] ?? [];
                const reworkTargets = selectedRun.workflow.reworkRules.filter(rule => rule.from === node.id).map(rule => rule.to);
                const status = state?.status ?? "idle";
                return <>
                  <div className="dag-pane-heading is-run-inspector"><div><span className="dag-eyebrow">节点详情</span><strong>{node.title}</strong></div><span className={`dag-status-pill is-${status}`}>{NODE_STATUS_LABELS[status] ?? status}</span></div>
                  {node.kind === "agent" && (() => {
                    const frozen = selectedRun.state.bindings?.[node.id];
                    const routeInfo = {
                      harnessId: attempt?.harnessId ?? frozen?.harnessId ?? node.harnessId,
                      modelId: attempt?.modelId ?? frozen?.modelBinding.modelId ?? node.modelId,
                      modelSource: attempt?.modelSource ?? frozen?.modelBinding.source ?? node.modelSource,
                      sharedConnectionId: attempt?.sharedConnectionId ?? frozen?.modelBinding.connectionId ?? node.sharedConnectionId,
                      providerName: attempt?.providerName ?? frozen?.modelBinding.providerName,
                      connectionName: attempt?.connectionName ?? frozen?.modelBinding.connectionName,
                    };
                    return (
                      <div style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-secondary)", marginBottom: 8 }}>
                        执行路由：{routeInfo.harnessId} · {formatWorkflowRouteBadge(routeInfo, agentModelConnections)}{routeInfo.modelId ? ` · ${routeInfo.modelId}` : ""}
                      </div>
                    );
                  })()}
                  {status === "waiting" && waitingParents.length > 0 && <div className="dag-node-message is-waiting"><strong>等待上游完成</strong><span>{waitingParents.map(id => selectedRun.workflow.nodes.find(item => item.id === id)?.title ?? id).join("、")}</span></div>}
                  {state?.error && <div className="dag-node-message is-error" role="alert"><AlertCircle size={15} /><span>{(() => {
                    const banner = formatWorkflowFailureBanner(attempt?.failureCategory);
                    return banner ? <><strong>{banner.title}：</strong>{state.error}</> : state.error;
                  })()}</span></div>}
                  {attempt && <details className="dag-evidence-card" open><summary><span>本次输入与执行证据</span><small>{attempt.finishedAt ? `${Math.max(0, Math.round((Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt)) / 100) / 10)} 秒` : "执行中"}</small></summary><dl className="dag-fact-list">{attempt.inputDigest && <div><dt>输入摘要</dt><dd><code>{attempt.inputDigest.slice(0, 16)}…</code></dd></div>}{attempt.files?.length ? <div><dt>改动文件</dt><dd>{attempt.files.map(file => `${file.path}（+${file.additions}/-${file.deletions}）`).join("、")}</dd></div> : null}</dl>{attempt.inputPreview && <pre>{attempt.inputPreview}</pre>}</details>}
                  {state?.output && <section className="dag-output-card"><div className="dag-section-title"><span>执行结果</span></div><pre>{state.output}</pre></section>}
                  {nodeEvidence && <details className="dag-evidence-card"><summary><span>完整 Diff</span><small>{evidence && evidence.revision < selectedRun.revision ? "结果可能已更新" : `${nodeEvidence.attempts.length} 次执行`}</small></summary>{nodeEvidence.attempts.map(item => <div key={item.attemptId} className="dag-diff-attempt"><strong>第 {item.number} 次 · {item.taskStatus}</strong>{item.files.map(file => <div key={item.attemptId + file.path} className="dag-diff-file"><div><code>{file.path}</code><span>{file.isNew ? "新增" : file.isDeleted ? "删除" : "修改"} · +{file.additions}/-{file.deletions}</span></div><pre>{file.diffText}{file.diffTruncated ? "\n…（Diff 已截断）" : ""}</pre></div>)}</div>)}{evidence?.truncated && <p className="dag-disclosure-note">本次 Diff 总量超过展示上限，后续文件请在各节点的文件视图中核对。</p>}</details>}
                  {status === "awaiting_approval" && <section className="dag-decision-card"><div className="dag-section-title"><span>等待你的决定</span></div><div className="dag-decision-actions"><button className="dag-button is-primary" type="button" disabled={busy} onClick={() => void decide(selectedRun, node.id, "approve")}>批准并继续</button><button className="dag-button is-danger-quiet" type="button" disabled={busy} onClick={() => void decide(selectedRun, node.id, "reject")}>拒绝并停止</button></div>{reworkTargets.map(target => <button key={target} className="dag-button is-quiet is-full" type="button" disabled={busy} onClick={() => void decide(selectedRun, node.id, "rework", target)}>返工给 {selectedRun.workflow.nodes.find(item => item.id === target)?.title}</button>)}{!reworkTargets.length && upstream.filter(id => selectedRun.workflow.nodes.find(item => item.id === id)?.access !== "read_only").slice(-1).map(target => <button key={target} className="dag-button is-quiet is-full" type="button" disabled={busy} onClick={() => void decide(selectedRun, node.id, "rework", target)}>要求上游修改</button>)}</section>}
                  {!["completed", "cancelled"].includes(selectedRun.status) && (["failed", "blocked"].includes(status) || (selectedRun.status === "blocked" && status === "completed" && node.kind === "agent")) && (() => {
                    const frozen = selectedRun.state.bindings?.[node.id];
                    const defaultRetry: UnifiedModelSelection = {
                      harnessId: frozen?.harnessId ?? node.harnessId,
                      modelSource: frozen?.modelBinding.source ?? node.modelSource,
                      ...(frozen?.modelBinding.source === "creaone" && frozen.modelBinding.connectionId
                        ? { sharedConnectionId: frozen.modelBinding.connectionId }
                        : node.modelSource === "creaone" && node.sharedConnectionId
                          ? { sharedConnectionId: node.sharedConnectionId }
                          : {}),
                      modelId: frozen?.modelBinding.modelId ?? node.modelId,
                      reasoning: node.reasoning ?? "auto",
                    };
                    const activeRetry = dagRetrySelection ?? defaultRetry;
                    return (
                      <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
                        {node.kind === "agent" && (
                          <UnifiedModelPicker
                            compact
                            showReasoning
                            idPrefix={`dag-retry-${node.id}`}
                            value={activeRetry}
                            onChange={setDagRetrySelection}
                            harnesses={harnesses}
                            models={models}
                            connections={agentModelConnections}
                            engineLabel="重试引擎"
                            modelLabel="重试模型（可切换来源/厂商）"
                          />
                        )}
                        <button className="dag-button is-primary is-full" type="button" disabled={busy} onClick={async () => {
                          let feedback = "";
                          if (status === "completed") {
                            const input = await promptInput({
                              title: "定向返工说明",
                              description: "请说明要修改什么（只有该 Agent 及其下游会重跑）。",
                              defaultValue: "",
                              placeholder: "输入修改意见…",
                              confirmLabel: "开始返工",
                            });
                            if (input === null) return;
                            feedback = input;
                          }
                          const defaultConnId = defaultRetry.modelSource === "creaone" ? (defaultRetry.sharedConnectionId ?? "") : "";
                          const activeConnId = activeRetry.modelSource === "creaone" ? (activeRetry.sharedConnectionId ?? "") : "";
                          const routeTargetChanged =
                            activeRetry.harnessId !== defaultRetry.harnessId ||
                            activeRetry.modelSource !== defaultRetry.modelSource ||
                            activeConnId !== defaultConnId;
                          const modelIdChanged = activeRetry.modelId !== defaultRetry.modelId;
                          const reasoningChanged = (activeRetry.reasoning ?? "auto") !== (defaultRetry.reasoning ?? "auto");
                          const needsRouteConfirm = attempt?.failureCategory === "route_changed" && !routeTargetChanged;
                          const payload = node.kind !== "agent"
                            ? (feedback || undefined)
                            : routeTargetChanged || needsRouteConfirm
                              ? {
                                ...(feedback ? { feedback } : {}),
                                harnessId: activeRetry.harnessId,
                                modelSource: activeRetry.modelSource,
                                ...(activeRetry.modelSource === "creaone"
                                  ? { sharedConnectionId: activeRetry.sharedConnectionId ?? "" }
                                  : { sharedConnectionId: "" }),
                                modelId: activeRetry.modelId,
                                ...(activeRetry.reasoning ? { reasoning: activeRetry.reasoning } : {}),
                                ...(needsRouteConfirm ? { confirmRouteChange: true } : {}),
                              }
                              : modelIdChanged || reasoningChanged
                                ? {
                                  ...(feedback ? { feedback } : {}),
                                  ...(modelIdChanged ? { modelId: activeRetry.modelId } : {}),
                                  ...(reasoningChanged ? { reasoning: activeRetry.reasoning ?? "auto" } : {}),
                                }
                                : (feedback || undefined);
                          await apiClient.retryDagNode(selectedRun.id, node.id, selectedRun.revision, payload).catch(error => setNotice(message(error)));
                          setDagRetrySelection(null);
                          await refreshRuns();
                        }}>{status === "completed" ? "定向返工并重试" : attempt?.failureCategory === "route_changed" && !dagRetrySelection ? "确认变更后路由并重试" : dagRetrySelection ? "应用新路由并重试" : "显式重试"} </button>
                      </div>
                    );
                  })()}
                </>;
              })() : <div className="dag-inspector-empty"><Workflow size={26} /><strong>选择一个运行节点</strong><span>查看输入、输出、Diff 和恢复证据。</span></div>}
            </div>
          </aside>
        </> : <main className="dag-run-empty"><div><Workflow size={34} /><span className="dag-eyebrow">自由编排运行</span><h2>还没有可查看的运行</h2><p>回到设计视图，保存模板并填写本次任务后即可启动。运行时，节点状态、输入证据和 Diff 会集中显示在这里。</p><button className="dag-button is-primary" type="button" onClick={() => setTab("design")}>返回设计</button></div></main>}
      </div>
    )}

    {templateToDelete && <ConfirmDialog title="删除自由编排模板？" tone="danger" confirmLabel="删除模板" busy={deletingTemplate}
      description={`将永久删除「${templateToDelete.workflow.name}」的全部保存版本。历史运行不受影响。`}
      detail={record?.graphId === templateToDelete.graphId
        ? dirty ? "当前画布还有未保存的更改，删除模板也会丢弃这份草稿。" : "当前画布会回到新的空白流程，角色、模块和其他模板不受影响。"
        : "该模板未在当前画布打开，当前草稿保持不变。"}
      onCancel={() => setTemplateToDelete(null)} onConfirm={() => void deleteSavedTemplate()} />}
    {pending && <ConfirmDialog title="要保存当前流程的更改吗？"
      description={`「${workflow.name.trim() || "未命名流程"}」有未保存的更改。放弃后将无法恢复这些更改。`}
      detail={validation.ok ? undefined : `暂时无法保存。请取消并修复校验问题：${validation.issues[0]?.message}`}
      confirmLabel={isCloseDestination(pending) ? "保存并退出" : "保存并切换"}
      confirmDisabled={!validation.ok} busy={busy}
      discard={{ label: "放弃更改", onClick: () => navigate(pending) }}
      onCancel={cancelPendingNavigation} onConfirm={() => void save(false, pending)} />}
    {notice && <div className={`dag-notice ${noticeIsError(notice) ? "is-error" : ""}`} role={noticeIsError(notice) ? "alert" : "status"}>
      {noticeIsError(notice) ? <AlertCircle size={16} /> : <CheckCircle2 size={16} />}
      <span>{notice}</span><button type="button" aria-label="关闭提示" onClick={() => setNotice("")}><X size={14} /></button>
    </div>}
  </div>;

  return createPortal(studio, document.body);
};
