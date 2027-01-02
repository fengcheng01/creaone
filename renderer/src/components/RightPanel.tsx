import { useSessionActivity, useTaskActivityState } from "./TaskCenter";
import { overviewStatusTone, sessionOverviewStatus } from "../utils/sessionOverview";
/**
 * 右侧按需上下文面板组件
 * Tab 1：代码快照列表、Unified Diff 着色对比、单文件/整轮一键撤销及 40901 冲突确认弹窗
 * Tab 2：纯 Node 办公数据表格（支持排序/搜索）+ ECharts 统计图 + 导出 .xlsx
 * Tab 3：结构化需求评审清单（按高危/中危/边界/测试分组、勾选进度、手动追加）+ 导出 Word (.docx)
 * Tab 4：Electron 内置双会话 CDP 工作浏览器（work / ephemeral 隔离）与人工接管面板
 */

import { resolvePermissionModeMeta } from "../utils/permissions";
import { focusAdjacentButton } from "../utils/buttonNavigation";
import { restoreFocusAfterRender } from "../utils/keyboardLayers";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import { WorktreeActions } from "./WorktreeActions";
import { ChangePath, RelatedFiles, WorkflowOverview } from "./WorkflowOverview";
import { WorkflowIcon } from "./ui/WorkflowIcon";
import { ArrowDown, ArrowUp, ArrowUpDown, BookmarkPlus, Download, RefreshCw, X } from "lucide-react";
import { Select } from "./ui/Select";
import { implementationGroups } from "../../../common/workflow-routing";

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  AgentTaskDraft,
  BrowserMode,
  FileConflictPreviewData,
  ReviewChecklistItem,
  ReviewItemLevel,
  RightTabType,
  TablePreviewChart
} from "../types/contract";
import { draftSubmittedLabel } from "../utils/taskDraft";
import {
  compareCells, formatCellText, matchesRow, toFiniteNumber, resolveChartSpec, tableNumericColumns, tablePageSize,
  type TableChartRange, type TableChartType, type TablePage
} from "../../../common/table-view";
import type { UnifiedDiffFileItem, UnifiedDiffTurnGroup } from "../utils/diffTimeline";
import { findTurnTablePreviewIndex, selectDiffFocusGroups } from "../utils/turnEvidence";
import { resolveHarnessDisplayMeta } from "../utils/harness";
import { browserReceiptText } from "../utils/browserUpdate";
import {
  resolveWorkflowApprovalAttention,
  resolveWorkflowCurrentPhaseLabel,
  resolveWorkflowStatusMeta
} from "../utils/orchestration";
import {
  createFallbackWorkflowGraphsState,
  projectWorkflowRunVisuals,
  resolveStudioEngineColor
} from "../utils/workflowGraph";
import { useWorkbench } from "../stores/workbench";
import { DiffGroup } from "./DiffGroup";
import { useArtifactPage } from "./ArtifactDetail";
import { DeliverablePanel, FileLink } from "./Deliverable";
import { deliverableSelectionKey } from "../utils/deliverableState";
import { FileCatalogPanel } from "./FileCatalog";
import { RecoveryPanel } from "./RecoveryPanel";
import { TaskDraftDialog } from "./TaskDraftDialog";
import { FileConflictCompare } from "./FileConflictCompare";
import { FileConflictDialog } from "./FileConflictDialog";
import { fileConflictConfirmation } from "../utils/fileConflictPreview";
import { SessionOverviewPanel } from "./SessionOverviewPanel";
import { summarizeAgentTasks } from "../utils/sessionOverview";
import { useCostDisplay } from "../hooks/useCostDisplay";
import { formatMultiCurrencyCostSummary } from "../utils/costFormat";
import { useSessionScopedState, isBoolean, isFiniteInteger, isSortState, isString } from "../hooks/useSessionScopedState";
import {
  isUserConfiguredSceneDefault,
  readSessionPanelState,
  reconcileScopedCollectionIndex,
  resolveFirstVisitRightTabResolution,
  writeSessionPanelState,
} from "../utils/sessionWorkspaceState";
import { BUILTIN_SCENES, resolveSceneMeta } from "../types/contract";
import {
  isTableFilterPresets,
  upsertTableFilterPreset,
  type TableFilterPreset,
} from "../utils/tableFilterPresets";

const EChartsTablePreview = React.lazy(() =>
  import("./TablePreviewChart").then(module => ({ default: module.TablePreviewChart }))
);

const RIGHT_TABS: Array<{ id: RightTabType; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "diff", label: "变更" },
  { id: "files", label: "产物" },
  { id: "table", label: "表格" },
  { id: "review", label: "评审" },
  { id: "browser", label: "浏览器" },
  { id: "orchestration", label: "编排" }
];

const REVIEW_LEVELS: ReviewItemLevel[] = ["高危", "中危", "边界", "测试"];

const REVIEW_LEVEL_CLASS: Record<ReviewItemLevel, string> = {
  高危: "high",
  中危: "medium",
  边界: "edge",
  测试: "test"
};

/** 冲突二次确认待执行动作 */
type ConflictPendingAction =
  | { kind: "single_snapshot"; snapshotId: string; filePath: string; message: string; preview?: FileConflictPreviewData }
  | { kind: "turn_snapshot"; turnId: string; message: string; preview?: FileConflictPreviewData }
  | { kind: "single_checkpoint"; checkpointId: string; filePath: string; message: string; preview?: FileConflictPreviewData }
  | { kind: "turn_checkpoint"; checkpointId: string; turnId: string; message: string; preview?: FileConflictPreviewData }
  | { kind: "worktree_merge"; taskId: string; taskRole: string; worktreeBranch?: string; message: string; preview?: FileConflictPreviewData };

type TableChartSelection = {
  scope: string;
  type?: TableChartType;
  labelKey?: string;
  valueKey?: string;
};

type TableChartDiscovery = {
  scope: string;
  chart?: TablePreviewChart;
  numericColumns: string[];
};

const isRightTab = (value: unknown): value is RightTabType =>
  typeof value === "string" && RIGHT_TABS.some(tab => tab.id === value);
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === "string";
const isBooleanRecord = (value: unknown): value is Record<string, boolean> =>
  typeof value === "object" && value !== null && !Array.isArray(value) &&
  Object.values(value).every(isBoolean);
const isChartSelection = (value: unknown): value is TableChartSelection =>
  typeof value === "object" && value !== null &&
  typeof (value as TableChartSelection).scope === "string" &&
  ((value as TableChartSelection).type === undefined || ["bar", "line", "pie"].includes(String((value as TableChartSelection).type))) &&
  ((value as TableChartSelection).labelKey === undefined || typeof (value as TableChartSelection).labelKey === "string") &&
  ((value as TableChartSelection).valueKey === undefined || typeof (value as TableChartSelection).valueKey === "string");
const EMPTY_TABLE_PRESETS: TableFilterPreset[] = [];

export const RightPanel: React.FC<{ overlay?: boolean }> = ({ overlay = false }) => {
  const {
    rightTab: selectedTab,
    activeHarness,
    activePermissionMode,
    sessionStats,
    approvalLoadState,
    recheckApprovals,
    setSourceTask,
    runtimeStatus,
    loadingSessionData,
    isStreaming,
    isStopping,
    messageQueue,
    deliverable,
    closeDeliverable,
    setRightTab,
    diffFocusRequest,
    clearDiffFocusRequest,
    tableFocusRequest,
    clearTableFocusRequest,
    tablePreviewTurnIds,
    tablePreviewEventIds,
    pushToast,
    activeSession,
    plugins,
    openSettings,
    diffTimeline,
    toggleRightPanel,
    sessionTasks,
    harnesses,
    deliveryCard,
    refreshSnapshots,
    refreshCheckpoints,
    refreshSessionTasks,
    revertSingleSnapshot,
    revertTurnSnapshots,
    revertCheckpoint,
    mergeAgentTask,
    discardAgentTask,
    tablePreviews,
    reviewChecklists,
    savingReview,
    toggleReviewItem,
    addReviewItem,
    exportExcelArtifact,
    exportWordArtifact,
    browserState,
    browserBusy,
    refreshBrowserState,
    savingWorkBrowserPreference,
    setWorkBrowserPreference,
    activeHarnessInfo,
    selectedHarnessModelId,
    openBrowserUrl,
    observeBrowser,
    actBrowser,
    toggleBrowserVisibility,
    closeBrowserPage,
    resolveBrowserHandoff,
    clearWorkBrowserStorage,
    sessionWorkflows,
    pendingApprovals,
    hasActiveWorkflow,
    workflowGraphsState,
    orchestrationPresets,
    orchestrationProfile,
    approveWorkflow,
    openOrchestratorStudio,
    createSession,
    scenes,
    scenesLoaded,
    storageRequest
  } = useWorkbench();
  const costDisplay = useCostDisplay();
  useEffect(() => {
    if (overlay && !document.querySelector("dialog[open]")) {
      // 当前工具在常驻标签时聚焦该标签；在「更多」里时聚焦带指示的触发器。
      const target = document.querySelector<HTMLButtonElement>(
        "#right-work-panel .right-tab[aria-pressed=true], #right-work-panel .right-more-trigger.active",
      ) ?? document.querySelector<HTMLButtonElement>("#right-work-panel .right-tab.active");
      target?.focus({ preventScroll: true });
    }
  }, [overlay]);

  const synced = runtimeStatus === "online" && !loadingSessionData && approvalLoadState === "ready";
  const activity = useSessionActivity(activeSession?.id ?? "");
  // 与侧栏同源的新鲜度：活动接口失败/离线时旧快照按未知处理，概览明确标记未同步。
  const { stale: activityStale } = useTaskActivityState();
  const overviewStatus = sessionOverviewStatus({
    recoveryCount: activity?.recoveryCount ?? 0,
    handoff: Boolean(browserState?.handoffRequired),
    synced,
    approvals: pendingApprovals.length,
    paused: Boolean(messageQueue?.paused),
    running: isStreaming || hasActiveWorkflow,
    activityStatus: activity?.status,
    stopping: isStopping,
    unverified: deliveryCard.status === "unverified",
    activityStale,
  });
  const overviewFailureLabel = synced && !activityStale && activity?.status === "failed"
    ? "查看失败原因"
    : synced && !activityStale && activity?.status === "interrupted" ? "查看中断原因" : undefined;
  const openOverviewFailure = () => {
    if (overlay) toggleRightPanel();
    requestAnimationFrame(() => {
      const banners = document.querySelectorAll<HTMLElement>(".main-stage .error-banner");
      const target = banners[banners.length - 1];
      if (target) {
        target.scrollIntoView({ block: "center" });
        target.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
      } else {
        // 找不到错误卡时不假装已定位：回到对话区并明示。
        document.querySelector<HTMLElement>(".composer-input")?.focus({ preventScroll: true });
        pushToast("未在对话区找到错误详情，请查看最近一轮消息", "info");
      }
    });
  };
  const overviewTasks = summarizeAgentTasks(sessionTasks);
  const overviewModel = selectedHarnessModelId || activeHarnessInfo.defaultModel || "默认模型";
  const activeTab = deliverable ? "files" : selectedTab;
  const rightTab = deliverable ? "file" : selectedTab;

  const [topologyFor, setTopologyFor] = useState<string | null>(null);
  const [miniGateFeedback, setMiniGateFeedback] = useState("");
  const [submittingMiniGate, setSubmittingMiniGate] = useState(false);

  const [showDeliveryPaths, setShowDeliveryPaths] = useState(false);
  const stateSessionId = activeSession?.id ?? "";
  const [selectedDiffKey, setSelectedDiffKey] = useSessionScopedState<string | null>(
    stateSessionId, "diff-selected", null, isNullableString,
  );
  const [focusedTurnId, setFocusedTurnId] = useState<string | null>(null);
  const [busyRevertId, setBusyRevertId] = useState<string | null>(null);
  const [conflictAction, setConflictAction] = useState<ConflictPendingAction | null>(null);
  const [confirmingConflict, setConfirmingConflict] = useState(false);
  const [draftTask, setDraftTask] = useState<{
    taskId: string;
    taskRole?: string;
    worktreeBranch?: string;
    draft?: AgentTaskDraft;
  } | null>(null);
  const [deliveryLogExpanded, setDeliveryLogExpanded] = useState(false);

  // 表格与图表状态
  const [selectedTableIndex, setSelectedTableIndex] = useSessionScopedState(stateSessionId, "table-index", 0, isFiniteInteger);
  const [tableSearch, setTableSearch] = useSessionScopedState(stateSessionId, "table-search", "", isString);
  const [sortState, setSortState] = useSessionScopedState<{ column: string; dir: "asc" | "desc" } | null>(
    stateSessionId, "table-sort", null, isSortState,
  );
  const [exportingExcel, setExportingExcel] = useState(false);
  const [lastExcelPath, setLastExcelPath] = useState<string | null>(null);
  const [chartSelection, setChartSelection] = useSessionScopedState<TableChartSelection>(
    stateSessionId, "table-chart", { scope: "" }, isChartSelection,
  );
  const [tablePresets, setTablePresets] = useSessionScopedState<TableFilterPreset[]>(
    stateSessionId, "table-presets", EMPTY_TABLE_PRESETS, isTableFilterPresets,
  );
  const [tablePresetName, setTablePresetName] = useState("");
  const [chartDiscovery, setChartDiscovery] = useState<TableChartDiscovery>({ scope: "", numericColumns: [] });
  const [fullChartKey, setFullChartKey] = useState<string | null>(null);

  // 评审清单状态
  const [selectedReviewIndex, setSelectedReviewIndex] = useSessionScopedState(stateSessionId, "review-index", 0, isFiniteInteger);
  const [newItemLevel, setNewItemLevel] = useState<ReviewItemLevel>("边界");
  const [newItemText, setNewItemText] = useState("");
  const [reviewWriteFailure, setReviewWriteFailure] = useState<{
    checklistId: string;
    itemId: string;
  } | null>(null);
  const [exportingWord, setExportingWord] = useState(false);
  const [lastWordPath, setLastWordPath] = useState<string | null>(null);

  // 工作浏览器交互状态
  const [selectedBrowserMode, setSelectedBrowserMode] = useState<BrowserMode>("work");
  const [browserUrlInput, setBrowserUrlInput] = useState("");
  const [editingBrowserUrl, setEditingBrowserUrl] = useState(false);
  const [elementsCollapsed, setElementsCollapsed] = useSessionScopedState(stateSessionId, "browser-elements-collapsed", false, isBoolean);
  const [elementFilter, setElementFilter] = useSessionScopedState(stateSessionId, "browser-element-filter", "", isString);
  const [confirmClearWork, setConfirmClearWork] = useState(false);
  const [previewZoomOpen, setPreviewZoomOpen] = useState(false);
  const orchestrationScrollRestoredRef = useRef<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const closeMoreMenu = (refocusTrigger = false) => {
    setMoreOpen(false);
    if (refocusTrigger) requestAnimationFrame(() => moreTriggerRef.current?.focus());
  };

  const [expandedGroups, setExpandedGroups] = useSessionScopedState<Record<string, boolean>>(
    stateSessionId, "diff-expanded", {}, isBooleanRecord,
  );
  const tableCountRef = useRef<{ sessionId: string; count: number } | null>(null);
  const reviewCountRef = useRef<{ sessionId: string; count: number } | null>(null);
  const restoredTableSelectionRef = useRef(false);
  const restoredReviewSelectionRef = useRef(false);
  // 首次访问落点解析状态：settled 前只是暂定落点。冷启动时场景配置
  // （全局配置接口）可能晚于首帧到达，未就绪时 scenes 只是出厂兜底，
  // 不得把「未知是否主动配置」误判为未配置并结算为概览；配置就绪后
  // 重新解析。手动选择/已存选择/明确工具定位一旦出现即结算，
  // 迟到配置不得覆盖。
  const tabResolutionRef = useRef<{
    sessionId: string;
    storedTab: RightTabType | null;
    appliedTab: RightTabType | null;
    settled: boolean;
  } | null>(null);
  // 本组件程序化设置的落点不落盘冒充用户选择；标记在 persist effect
  // 消费后即清除，避免吞掉随后真实的手动切换。
  const ownTabRef = useRef<{ sessionId: string; tab: RightTabType } | null>(null);
  const persistSessionRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (!stateSessionId) return;
    let resolution = tabResolutionRef.current;
    if (!resolution || resolution.sessionId !== stateSessionId) {
      resolution = {
        sessionId: stateSessionId,
        storedTab: readSessionPanelState<RightTabType | null>(
          localStorage, stateSessionId, "right-tab", null,
          (value): value is RightTabType | null => value === null || isRightTab(value),
        ),
        appliedTab: null,
        settled: false,
      };
      tabResolutionRef.current = resolution;
      restoredTableSelectionRef.current = readSessionPanelState<number | null>(
        localStorage, stateSessionId, "table-index", null,
        (value): value is number => typeof value === "number",
      ) !== null;
      restoredReviewSelectionRef.current = readSessionPanelState<number | null>(
        localStorage, stateSessionId, "review-index", null,
        (value): value is number => typeof value === "number",
      ) !== null;
    }
    if (resolution.settled) return;
    const explicitTab = diffFocusRequest?.sessionId === stateSessionId ? "diff" as const
      : tableFocusRequest?.sessionId === stateSessionId ? "table" as const
      : storageRequest?.sessionId === stateSessionId ? "files" as const
      : null;
    // 暂定期内面板被外部改动（手动点击标题栏图标、工具直达、切换场景等）：
    // 视为已选定并结算，迟到配置不再跳面板。
    if (!explicitTab && resolution.appliedTab !== null && selectedTab !== resolution.appliedTab) {
      resolution.settled = true;
      return;
    }
    // 首次访问落点：明确工具定位请求 > 本会话已存选择 > 用户主动配置的场景
    // 默认面板 > 概览（普通会话产品默认值）。不继承上个会话标签、也不落盘
    // 冒充本会话选择；用户手动切换后才由下方 effect 按会话保存。
    const sceneConfig = resolveSceneMeta(activeSession?.scene, scenes);
    const next = resolveFirstVisitRightTabResolution(resolution.storedTab, {
      explicitTab,
      scenesLoaded,
      sceneDefaultTab: sceneConfig.defaultRightTab,
      sceneDefaultConfigured: isUserConfiguredSceneDefault(
        sceneConfig,
        BUILTIN_SCENES.find(scene => scene.id === sceneConfig.id)?.defaultRightTab,
      ),
    });
    resolution.appliedTab = next.tab;
    resolution.settled = next.settled;
    if (next.tab !== selectedTab) {
      ownTabRef.current = { sessionId: stateSessionId, tab: next.tab };
      setRightTab(next.tab);
    }
  }, [stateSessionId, selectedTab, setRightTab, scenes, scenesLoaded, activeSession?.scene,
    diffFocusRequest, tableFocusRequest, storageRequest]);

  useEffect(() => {
    if (!stateSessionId) return;
    const resolution = tabResolutionRef.current;
    if (!resolution || resolution.sessionId !== stateSessionId) return;
    const own = ownTabRef.current;
    ownTabRef.current = null;
    if (persistSessionRef.current !== stateSessionId) {
      // 切会话后的首个 passive 阶段可能仍带着上个会话的面板值，
      // 程序化落点尚未应用到 selectedTab：等应用后的渲染再判断，
      // 绝不把旧面板写进新会话。
      if (own?.sessionId === stateSessionId && own.tab !== selectedTab) {
        ownTabRef.current = own;
        return;
      }
      persistSessionRef.current = stateSessionId;
      // 首次落点（暂定或已结算）不落盘冒充本会话选择。
      if (selectedTab === resolution.appliedTab) return;
    }
    // 本组件程序化应用的落点（如配置就绪后跳评审）不落盘。
    if (own?.sessionId === stateSessionId && own.tab === selectedTab) return;
    // 外部/手动改动同样结算暂定落点，随后按会话保存该选择。
    if (!resolution.settled && resolution.appliedTab !== null && selectedTab !== resolution.appliedTab) {
      resolution.settled = true;
    }
    writeSessionPanelState(localStorage, stateSessionId, "right-tab", selectedTab);
  }, [stateSessionId, selectedTab]);

  // 本面板内的手动选面板：立即结算暂定落点并落盘（含点选当前面板，
  // 此时 selectedTab 不变、persist effect 不会触发），迟到配置不覆盖。
  const selectRightTab = (tab: RightTabType) => {
    const resolution = tabResolutionRef.current;
    if (resolution && resolution.sessionId === stateSessionId) resolution.settled = true;
    if (stateSessionId) writeSessionPanelState(localStorage, stateSessionId, "right-tab", tab);
    setRightTab(tab);
  };

  useEffect(() => {
    setFocusedTurnId(null);
    setDeliveryLogExpanded(false);
  }, [activeSession?.id]);

  /** 变更文件列表更新时，若当前展开的文件已不存在则清除选择（默认不展开，点击文件时才就地展开） */
  useEffect(() => {
    if (diffTimeline.items.length > 0 && selectedDiffKey && !diffTimeline.items.some((s) => s.key === selectedDiffKey)) {
      setSelectedDiffKey(null);
    }
  }, [diffTimeline.items, selectedDiffKey]);

  /** 新增表格或评审清单时自动定位到最新一份 */
  useEffect(() => {
    setLastExcelPath(null);
    setFullChartKey(null);
    const count = tablePreviews.length;
    const nextIndex = reconcileScopedCollectionIndex(
      tableCountRef.current, stateSessionId, count, selectedTableIndex,
      restoredTableSelectionRef.current,
    );
    if (nextIndex !== null && nextIndex !== selectedTableIndex) setSelectedTableIndex(nextIndex);
    tableCountRef.current = { sessionId: stateSessionId, count };
  }, [stateSessionId, tablePreviews.length, selectedTableIndex, setSelectedTableIndex]);

  // 消费本轮变更定位请求：只匹配当前会话的 turnId 分组，绝不回退选中最新一组。
  useEffect(() => {
    if (!diffFocusRequest || rightTab !== "diff") return;
    if (!activeSession?.id || diffFocusRequest.sessionId !== activeSession.id) return;
    const frame = window.requestAnimationFrame(() => {
      const wantWorktree = diffFocusRequest.source === "worktree";
      const matchingGroups = selectDiffFocusGroups(diffTimeline.groups, diffFocusRequest);
      const firstGroup = matchingGroups[0];
      if (firstGroup) {
        const targetItem = firstGroup.items.find(item => !item.reverted) ?? firstGroup.items[0];
        setExpandedGroups(prev => ({ ...prev, [firstGroup.key]: true }));
        if (targetItem) setSelectedDiffKey(targetItem.key);
        setFocusedTurnId(`${firstGroup.source}:${firstGroup.turnId}:${firstGroup.key}`);
        window.requestAnimationFrame(() => {
          document.querySelector<HTMLElement>(`[data-diff-group-key="${CSS.escape(firstGroup.key)}"]`)?.scrollIntoView({ block: "start" });
        });
      } else {
        setFocusedTurnId(null);
        setSelectedDiffKey(null);
        pushToast(wantWorktree ? "未找到该隔离 Worktree 的变更记录，已打开变更面板" : "未找到本轮对应的变更记录，已打开变更面板", "info");
      }
      clearDiffFocusRequest();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [diffFocusRequest, rightTab, activeSession?.id, diffTimeline.groups, clearDiffFocusRequest, pushToast]);

  // 消费本轮表格定位请求：只切换选中表格，保留 tableSearch 与 sortState。
  useEffect(() => {
    if (!tableFocusRequest || rightTab !== "table") return;
    if (!activeSession?.id || tableFocusRequest.sessionId !== activeSession.id) return;
    const index = findTurnTablePreviewIndex(
      tablePreviewEventIds,
      tablePreviewTurnIds,
      tableFocusRequest.turnId,
      tablePreviews
    );
    if (index >= 0 && index < tablePreviews.length) {
      setSelectedTableIndex(index);
      setLastExcelPath(null);
    } else {
      pushToast("未找到本轮对应的表格预览，已打开表格面板", "info");
    }
    clearTableFocusRequest();
  }, [tableFocusRequest, rightTab, activeSession?.id, tablePreviews, tablePreviewEventIds, tablePreviewTurnIds, clearTableFocusRequest, pushToast]);

  useEffect(() => {
    setLastWordPath(null);
    const count = reviewChecklists.length;
    const nextIndex = reconcileScopedCollectionIndex(
      reviewCountRef.current, stateSessionId, count, selectedReviewIndex,
      restoredReviewSelectionRef.current,
    );
    if (nextIndex !== null && nextIndex !== selectedReviewIndex) setSelectedReviewIndex(nextIndex);
    reviewCountRef.current = { sessionId: stateSessionId, count };
  }, [stateSessionId, reviewChecklists.length, selectedReviewIndex, setSelectedReviewIndex]);

  /** 同步服务端浏览器模式与地址栏显示 */
  useEffect(() => {
    if (browserState?.mode) {
      setSelectedBrowserMode(browserState.mode);
    }
  }, [browserState?.mode]);

  useEffect(() => {
    if (!editingBrowserUrl) {
      setBrowserUrlInput(browserState?.url ?? "");
    }
  }, [browserState?.url, editingBrowserUrl]);

  /** 切换会话时收起二次确认并关闭放大预览 */
  useEffect(() => {
    setConfirmClearWork(false);
    setDraftTask(null);
    setConflictAction(null);
    setTopologyFor(null);
    setPreviewZoomOpen(false);
    setDeliveryLogExpanded(false);
  }, [activeSession?.id]);

  /** 当截图被清空或替换时自动复位放大预览弹窗，避免下次观察自动重现 */
  useEffect(() => {
    setPreviewZoomOpen(false);
  }, [browserState?.screenshotDataUrl]);

  useEffect(() => {
    if (!moreOpen) return;
    const close = (event: PointerEvent) => {
      if (!(event.target as Element | null)?.closest(".right-more-wrap")) setMoreOpen(false);
    };
    // 菜单层 Esc 兜底：焦点不在菜单内时也先关菜单（有模态弹窗时让弹窗先关）。
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("dialog[open], .modal-backdrop")) return;
      event.preventDefault();
      event.stopPropagation();
      setMoreOpen(false);
      moreTriggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [moreOpen]);

  /** 切换双会话浏览器模式：若当前会话已接入桌面浏览器且未处于接管中，立即同步切换后端分区 */
  const handleSwitchBrowserMode = (nextMode: BrowserMode) => {
    if (browserBusy || browserState?.handoffRequired) return;
    setSelectedBrowserMode(nextMode);
    if (activeSession && browserState?.supported && browserState.mode !== nextMode) {
      void observeBrowser(nextMode);
    }
  };

  /** 当前前端选择的模式与后端运行中浏览器模式是否尚未同步完成 */
  const browserModeMismatch = Boolean(browserState && selectedBrowserMode !== browserState.mode);

  const safeTableIdx = Math.min(selectedTableIndex, Math.max(0, tablePreviews.length - 1));
  const activeTable = tablePreviews[safeTableIdx];
  const chartScope = activeTable
    ? JSON.stringify([
        activeSession?.id, activeTable.eventId ?? safeTableIdx, activeTable.title,
        activeTable.rowCount ?? activeTable.rows.length
      ])
    : "";
  const currentChartSelection = chartSelection.scope === chartScope ? chartSelection : null;
  const currentChartDiscovery = chartDiscovery.scope === chartScope ? chartDiscovery : null;
  const chartSearch = tableSearch.trim();
  const chartFilterKey = JSON.stringify([chartScope, chartSearch]);
  const showFullChart = Boolean(chartSearch && fullChartKey === chartFilterKey);
  const chartRange: TableChartRange = chartSearch && !showFullChart ? "filtered" : "all";
  const localRows = useMemo(() => {
    if (!activeTable || activeTable.eventId) return [];
    const query = tableSearch.trim().toLowerCase();
    const rows = activeTable.rows.filter(row => matchesRow(activeTable.columns, row, query));
    if (!sortState) return rows;
    const { column, dir } = sortState;
    return rows.sort((a, b) => compareCells(a[column], b[column], dir));
  }, [activeTable, tableSearch, sortState]);
  const size = tablePageSize(activeTable?.columns.length ?? 1);
  const params = new URLSearchParams({ q: tableSearch, ...(sortState ?? {}) });
  const knownChart = activeTable ? resolveChartSpec(activeTable) : null;
  const requestBaseChart = knownChart ?? currentChartDiscovery?.chart ?? null;
  const requestOverrideValid = Boolean(
    activeTable && currentChartSelection?.labelKey && currentChartSelection.valueKey
      && currentChartSelection.labelKey !== currentChartSelection.valueKey
      && activeTable.columns.includes(currentChartSelection.labelKey)
      && activeTable.columns.includes(currentChartSelection.valueKey)
  );
  const requestLabelKey = requestOverrideValid
    ? currentChartSelection!.labelKey
    : requestBaseChart?.labelKey;
  const requestValueKey = requestOverrideValid
    ? currentChartSelection!.valueKey
    : requestBaseChart?.valueKey;
  if (requestLabelKey && requestValueKey && requestLabelKey !== requestValueKey) {
    params.set("chartLabel", requestLabelKey);
    params.set("chartValue", requestValueKey);
    params.set("chartRange", chartRange);
  }
  const tablePage = useArtifactPage<TablePage>(
    activeSession?.id, "table", selectedTab === "table" ? activeTable?.eventId : undefined,
    Math.ceil(localRows.length / size), params.toString()
  );
  const { value: remote } = tablePage;
  const visibleRows = remote?.rows ?? tablePage.preview?.rows ?? localRows.slice(tablePage.page * size, (tablePage.page + 1) * size);
  const displayBaseChart = knownChart ?? remote?.chart ?? tablePage.previous?.chart ?? currentChartDiscovery?.chart ?? null;
  const displayOverrideValid = Boolean(
    activeTable && currentChartSelection?.labelKey && currentChartSelection.valueKey
      && currentChartSelection.labelKey !== currentChartSelection.valueKey
      && activeTable.columns.includes(currentChartSelection.labelKey)
      && activeTable.columns.includes(currentChartSelection.valueKey)
  );
  const chartLabelKey = displayOverrideValid ? currentChartSelection!.labelKey! : displayBaseChart?.labelKey;
  const chartValueKey = displayOverrideValid ? currentChartSelection!.valueKey! : displayBaseChart?.valueKey;
  const resolvedChart: TablePreviewChart | null = activeTable && chartLabelKey && chartValueKey
    ? {
        type: currentChartSelection?.type ?? displayBaseChart?.type ?? "bar",
        labelKey: chartLabelKey,
        valueKey: chartValueKey,
        unit: displayBaseChart?.valueKey === chartValueKey ? displayBaseChart.unit : undefined
      }
    : null;
  const activeTablePresets = tablePresets.filter(preset => preset.scope === chartScope);
  const saveTablePreset = () => {
    if (!chartScope) return;
    const name = tablePresetName.trim() || `筛选 ${activeTablePresets.length + 1}`;
    const preset: TableFilterPreset = {
      id: typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
      scope: chartScope,
      name,
      search: tableSearch,
      sort: sortState,
      chart: resolvedChart
        ? {
            scope: chartScope,
            type: resolvedChart.type,
            labelKey: resolvedChart.labelKey,
            valueKey: resolvedChart.valueKey,
          }
        : { scope: chartScope },
      range: chartRange,
    };
    setTablePresets(current => upsertTableFilterPreset(current, preset));
    setTablePresetName("");
  };
  const applyTablePreset = (presetId: string) => {
    const preset = activeTablePresets.find(item => item.id === presetId);
    if (!preset || preset.scope !== chartScope) return;
    setTableSearch(preset.search);
    setSortState(preset.sort);
    setChartSelection(preset.chart);
    setFullChartKey(preset.range === "all" && preset.search.trim()
      ? JSON.stringify([preset.scope, preset.search.trim()])
      : null);
  };
  const numericSet = new Set<string>(activeTable ? tableNumericColumns(activeTable) : []);
  for (const value of [
    ...(currentChartDiscovery?.numericColumns ?? []),
    ...(remote?.numericColumns ?? []),
    ...(tablePage.previous?.numericColumns ?? [])
  ]) numericSet.add(value);
  if (chartValueKey) numericSet.add(chartValueKey);
  const chartNumericColumns = activeTable
    ? activeTable.columns.filter(column => numericSet.has(column))
    : [];
  let chartSource: TablePage | undefined;
  const chartSources = chartRange === "filtered" ? [remote] : [remote, tablePage.previous];
  for (const source of chartSources) {
    if (!source?.chart) continue;
    if (source.chart.labelKey === chartLabelKey && source.chart.valueKey === chartValueKey
      && source.chartRange === chartRange) {
      chartSource = source;
      break;
    }
  }
  const localChartRows = activeTable?.rows.length && chartRange === "filtered"
    ? activeTable.rows.filter(row => matchesRow(activeTable.columns, row, chartSearch.toLowerCase()))
    : activeTable?.rows ?? [];
  const chartRows = chartSource?.chartRows ?? localChartRows;
  const chartLoading = Boolean(activeTable?.eventId && resolvedChart && !chartSource);

  useEffect(() => {
    if (!chartScope || !remote) return;
    setChartDiscovery(current => current.scope === chartScope ? current : {
      scope: chartScope,
      chart: remote.chart,
      numericColumns: remote.numericColumns
    });
  }, [chartScope, remote]);

  const updateTableChart = (patch: {
    type?: TableChartType;
    labelKey?: string;
    valueKey?: string;
  }) => {
    if (!resolvedChart || !chartScope) return;
    setChartSelection({
      scope: chartScope,
      type: resolvedChart.type,
      labelKey: resolvedChart.labelKey,
      valueKey: resolvedChart.valueKey,
      ...patch
    });
  };

  const safeReviewIdx = Math.min(selectedReviewIndex, Math.max(0, reviewChecklists.length - 1));
  const activeReview = reviewChecklists[safeReviewIdx] ?? null;
  useEffect(() => {
    setNewItemText("");
    setLastWordPath(null);
    setReviewWriteFailure(null);
  }, [activeSession?.id, activeReview?.checklistId]);

  const reviewStats = useMemo(() => {
    const items = activeReview?.items ?? [];
    const total = items.length;
    const done = items.filter((i) => i.done).length;
    const percent = total > 0 ? Math.round((done / total) * 100) : 0;
    const grouped = REVIEW_LEVELS.map((level) => ({
      level,
      items: items.filter((i) => i.level === level)
    })).filter((g) => g.items.length > 0);
    return { total, done, percent, grouped };
  }, [activeReview]);

  /** 切换列排序状态 */
  const handleToggleSort = (column: string) => {
    setSortState((prev) => {
      if (!prev || prev.column !== column) return { column, dir: "asc" };
      if (prev.dir === "asc") return { column, dir: "desc" };
      return null;
    });
  };

  const saveReviewToggle = async (checklistId: string, index: number, itemId: string) => {
    const ok = await toggleReviewItem(index, itemId);
    setReviewWriteFailure(ok ? null : { checklistId, itemId });
  };

  /** 执行单文件撤销（兼容快照与 Git Checkpoint） */
  const handleRevertSingleItem = async (item: UnifiedDiffFileItem, force = false) => {
    setBusyRevertId(item.key);
    try {
      if (item.source === "git_checkpoint" && item.checkpointId) {
        const res = await revertCheckpoint(item.checkpointId, item.filePath, force);
        if (res.conflict) {
          setConflictAction({
            kind: "single_checkpoint",
            checkpointId: item.checkpointId,
            filePath: item.filePath,
            message: res.message || "文件已被外部修改，是否确认强制覆盖回滚？",
            preview: res.preview
          });
        }
      } else if (item.snapshotId) {
        const res = await revertSingleSnapshot(item.snapshotId, force);
        if (res.conflict) {
          setConflictAction({
            kind: "single_snapshot",
            snapshotId: item.snapshotId,
            filePath: item.filePath,
            message: res.message || "文件已被外部修改，是否确认强制覆盖回滚？",
            preview: res.preview
          });
        }
      }
    } finally {
      setBusyRevertId(null);
    }
  };

  /** 执行整轮撤销（兼容快照与 Git Checkpoint） */
  const handleRevertTurnGroup = async (
    grp: { source: "git_checkpoint" | "file_snapshot"; turnId: string; checkpointId?: string; key: string },
    force = false
  ) => {
    setBusyRevertId(grp.key);
    try {
      if (grp.source === "git_checkpoint" && grp.checkpointId) {
        const res = await revertCheckpoint(grp.checkpointId, undefined, force);
        if (res.conflict) {
          setConflictAction({
            kind: "turn_checkpoint",
            checkpointId: grp.checkpointId,
            turnId: grp.turnId,
            message: res.message || "本轮存在已被外部修改的文件，是否确认整轮强制覆盖回滚？",
            preview: res.preview
          });
        }
      } else {
        const res = await revertTurnSnapshots(grp.turnId, force);
        if (res.conflict) {
          setConflictAction({
            kind: "turn_snapshot",
            turnId: grp.turnId,
            message: res.message || "本轮存在已被外部修改的文件，是否确认整轮强制覆盖回滚？",
            preview: res.preview
          });
        }
      }
    } finally {
      setBusyRevertId(null);
    }
  };

  /** 执行 Worktree 任务改动采纳合并（处理 40901 文件冲突） */
  const handleMergeWorktreeGroup = async (
    grp: { key: string; taskId?: string; taskRole?: string; worktreeBranch?: string },
    force = false
  ) => {
    if (!grp.taskId) return;
    setBusyRevertId(grp.key);
    try {
      const res = await mergeAgentTask(grp.taskId, force);
      if (res.conflict) {
        setConflictAction({
          kind: "worktree_merge",
          taskId: grp.taskId,
          taskRole: grp.taskRole || "子任务",
          worktreeBranch: grp.worktreeBranch,
          message: res.message || "主工作区存在冲突文件，是否确认强制覆盖合并？",
          preview: res.preview
        });
      }
    } finally {
      setBusyRevertId(null);
    }
  };

  /** 打开试改送审预览：确认前只读，不改动工作树 */
  const handleOpenTaskDraft = (grp: {
    taskId?: string;
    taskRole?: string;
    worktreeBranch?: string;
    taskDraft?: AgentTaskDraft;
  }) => {
    if (!grp.taskId) return;
    setDraftTask({
      taskId: grp.taskId,
      taskRole: grp.taskRole,
      worktreeBranch: grp.worktreeBranch,
      draft: grp.taskDraft
    });
  };

  /** 执行 Worktree 任务改动丢弃并清理 */
  const handleDiscardWorktreeGroup = async (grp: { key: string; taskId?: string }) => {
    if (!grp.taskId) return;
    setBusyRevertId(grp.key);
    try {
      await discardAgentTask(grp.taskId);
    } finally {
      setBusyRevertId(null);
    }
  };

  /** 冲突确认后强制执行覆盖回滚或 Worktree 合并 */
  const handleConfirmForceRevert = async () => {
    if (!conflictAction || confirmingConflict) return;
    const pending = conflictAction;
    const confirmation = fileConflictConfirmation(pending.preview);
    setConfirmingConflict(true);
    if (pending.kind === "single_snapshot") {
      setBusyRevertId(`snap:${pending.snapshotId}`);
      try {
        const result = await revertSingleSnapshot(pending.snapshotId, true, confirmation);
        setConflictAction(result.conflict
          ? { ...pending, message: result.message || pending.message, preview: result.preview }
          : null);
      } finally {
        setBusyRevertId(null);
      }
    } else if (pending.kind === "turn_snapshot") {
      setBusyRevertId(`snap:${pending.turnId}`);
      try {
        const result = await revertTurnSnapshots(pending.turnId, true, confirmation);
        setConflictAction(result.conflict
          ? { ...pending, message: result.message || pending.message, preview: result.preview }
          : null);
      } finally {
        setBusyRevertId(null);
      }
    } else if (pending.kind === "single_checkpoint") {
      setBusyRevertId(`cp:${pending.checkpointId}:${pending.filePath}`);
      try {
        const result = await revertCheckpoint(pending.checkpointId, pending.filePath, true, confirmation);
        setConflictAction(result.conflict
          ? { ...pending, message: result.message || pending.message, preview: result.preview }
          : null);
      } finally {
        setBusyRevertId(null);
      }
    } else if (pending.kind === "worktree_merge") {
      setBusyRevertId(`wt:${pending.taskId}`);
      try {
        const result = await mergeAgentTask(pending.taskId, true, confirmation);
        setConflictAction(result.conflict
          ? { ...pending, message: result.message || pending.message, preview: result.preview }
          : null);
      } finally {
        setBusyRevertId(null);
      }
    } else {
      setBusyRevertId(`cp:${pending.checkpointId}`);
      try {
        const result = await revertCheckpoint(pending.checkpointId, undefined, true, confirmation);
        setConflictAction(result.conflict
          ? { ...pending, message: result.message || pending.message, preview: result.preview }
          : null);
      } finally {
        setBusyRevertId(null);
      }
    }
    setConfirmingConflict(false);
  };

  /** 导出当前表格为 .xlsx */
  const handleExportExcel = async () => {
    if (!activeTable || exportingExcel || tablePage.status || tablePage.preview) return;
    setExportingExcel(true);
    try {
      const res = await exportExcelArtifact(activeTable.eventId && remote ? {
        eventId: activeTable.eventId,
        indices: remote.indices
      } : {
        title: activeTable.title,
        columns: activeTable.columns,
        rows: localRows
      });
      if (res) {
        setLastExcelPath(res.filePath);
      }
    } finally {
      setExportingExcel(false);
    }
  };

  /** 导出当前评审清单为 .docx */
  const handleExportWord = async () => {
    if (!activeReview || exportingWord) return;
    setExportingWord(true);
    try {
      const res = await exportWordArtifact({
        title: activeReview.title,
        summary: activeReview.summary,
        items: activeReview.items.map((i: ReviewChecklistItem) => ({
          level: i.level,
          text: i.text,
          done: i.done
        }))
      });
      if (res) {
        setLastWordPath(res.filePath);
      }
    } finally {
      setExportingWord(false);
    }
  };

  const handleAddCheck = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newItemText.trim();
    if (!trimmed) return;
    if (await addReviewItem(safeReviewIdx, newItemLevel, trimmed)) setNewItemText("");
  };

  const workBrowserPlugin = useMemo(
    () => plugins.find((p) => p.id === "work-browser") ?? null,
    [plugins]
  );

  const filteredBrowserElements = useMemo(() => {
    const list = browserState?.elements ?? [];
    const q = elementFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (el) =>
        el.targetId.toLowerCase().includes(q) ||
        el.role.toLowerCase().includes(q) ||
        el.name.toLowerCase().includes(q) ||
        el.tag.toLowerCase().includes(q)
    );
  }, [browserState?.elements, elementFilter]);

  const handleOpenBrowserSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setEditingBrowserUrl(false);
    await openBrowserUrl(browserUrlInput, selectedBrowserMode);
  };

  const formatBrowserUpdatedAt = (iso?: string): string => {
    if (!iso) return "—";
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) return "—";
    return new Date(ts).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
  };

  /** 右侧「⚡ 实时编排」Tab 所需状态与投影 */
  const latestWorkflowRun = sessionWorkflows.find(run => run.sessionId === activeSession?.id) ?? null;
  const managedTasks = useMemo(() => new Set(sessionTasks
    .filter(task => task.sessionId === activeSession?.id && Boolean(task.worktreePath) &&
      (task.status === "completed" || task.status === "failed" || task.status === "cancelled"))
    .map(task => task.id)), [sessionTasks, activeSession?.id]);
  const worktrees = diffTimeline.groups.filter(group =>
    group.source === "worktree_task" && group.taskId && managedTasks.has(group.taskId)
  );
  const overviewKey = latestWorkflowRun?.id ?? activeSession?.id;
  const hasOverview = Boolean(latestWorkflowRun || worktrees.length);

  useEffect(() => {
    if (selectedTab !== "orchestration" || !stateSessionId || loadingSessionData) return;
    if (orchestrationScrollRestoredRef.current === stateSessionId) return;
    orchestrationScrollRestoredRef.current = stateSessionId;
    const scrollTop = readSessionPanelState(
      sessionStorage,
      stateSessionId,
      "orchestration-scroll",
      0,
      isFiniteInteger,
    );
    if (!scrollTop) return;
    const frame = window.requestAnimationFrame(() => {
      const scroller = document.querySelector<HTMLElement>(".right-content");
      if (scroller) scroller.scrollTop = scrollTop;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [loadingSessionData, selectedTab, stateSessionId]);

  const openWorkflowDiagnostics = (runId: string, nodeId?: string) => {
    if (!stateSessionId) return;
    const scroller = document.querySelector<HTMLElement>(".right-content");
    writeSessionPanelState(
      sessionStorage,
      stateSessionId,
      "orchestration-scroll",
      Math.max(0, Math.round(scroller?.scrollTop ?? 0)),
    );
    openOrchestratorStudio("runtime", nodeId, runId);
  };

  const showTopology = !hasOverview || topologyFor === overviewKey;
  const worktreeActions = (group: UnifiedDiffTurnGroup) => (
    <WorktreeActions key={group.taskDraft?.candidateTree ?? group.key} group={group} busy={busyRevertId !== null}
      onPreview={() => handleOpenTaskDraft(group)}
      onMerge={() => void handleMergeWorktreeGroup(group)}
      onDiscard={() => void handleDiscardWorktreeGroup(group)} />
  );
  const openWorktreeDiff = (key: string) => {
    const group = worktrees.find(group => group.items.some(item => item.key === key));
    if (group) setExpandedGroups(prev => ({ ...prev, [group.key]: true }));
    setSelectedDiffKey(key);
    selectRightTab("diff");
    requestAnimationFrame(() => document.querySelector(".right-content .diff-file-row.active")?.scrollIntoView({ block: "center" }));
  };
  const workflowApprovalAttention = resolveWorkflowApprovalAttention(
    latestWorkflowRun,
    pendingApprovals.length
  );
  const activeOrFallbackGraph = useMemo(() => {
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

  const miniDisplayGraph = latestWorkflowRun?.graphSnapshot ?? activeOrFallbackGraph;
  const miniVisualProjection = useMemo(
    () => projectWorkflowRunVisuals(latestWorkflowRun, miniDisplayGraph, { pendingApprovals }),
    [latestWorkflowRun, miniDisplayGraph, pendingApprovals]
  );

  const handleMiniGateDecision = async (decision: "approve" | "revise" | "reject") => {
    if (!latestWorkflowRun || submittingMiniGate) return;
    setSubmittingMiniGate(true);
    try {
      const trimmed = miniGateFeedback.trim();
      const updated = await approveWorkflow(latestWorkflowRun.id, {
        decision,
        ...(trimmed ? { feedback: trimmed } : {})
      });
      if (updated) setMiniGateFeedback("");
    } finally {
      setSubmittingMiniGate(false);
    }
  };

  const renderRightTab = (tab: typeof RIGHT_TABS[number], inMenu = false) => {
    let badge = "";
    let countText = "";
    let dotTone: "" | "live" | "waiting" = "";
    let hasContent = tab.id === "files" || tab.id === "browser" || (tab.id === "orchestration" && hasOverview);
    if (tab.id === "diff" && diffTimeline.totalFiles > 0) {
      badge = " · " + diffTimeline.totalFiles + " 条变更记录";
      countText = activeTab === "diff" ? "" : String(diffTimeline.totalFiles);
      hasContent = true;
    } else if (tab.id === "table" && tablePreviews.length > 0) {
      badge = " (" + tablePreviews.length + ")";
      countText = String(tablePreviews.length);
      hasContent = true;
    } else if (tab.id === "review" && reviewStats.total > 0) {
      badge = " (" + reviewStats.done + "/" + reviewStats.total + ")";
      countText = reviewStats.done + "/" + reviewStats.total;
      hasContent = true;
    } else if (tab.id === "browser") {
      if (browserState?.handoffRequired) {
        badge = " · 待接管";
        dotTone = "waiting";
      } else if (browserState?.isOpen) {
        badge = " · 运行中";
        dotTone = "live";
      }
    } else if (tab.id === "orchestration" && latestWorkflowRun) {
      hasContent = true;
      if (workflowApprovalAttention.active) {
        badge = " · " + workflowApprovalAttention.label;
        dotTone = "waiting";
      } else if (hasActiveWorkflow) {
        badge = " · R" + latestWorkflowRun.round;
        dotTone = "live";
      }
    }
    return (
      <button
        key={(inMenu ? "menu-" : "tab-") + tab.id}
        type="button"
        role={inMenu ? "menuitemradio" : undefined}
        aria-checked={inMenu ? activeTab === tab.id : undefined}
        className={"right-tab " + (activeTab === tab.id ? "active " : "") + (!hasContent ? "is-empty " : "") +
          (tab.id === "browser" && browserState?.handoffRequired ? "handoff-alert " : "") +
          (tab.id === "orchestration" && hasActiveWorkflow ? "orch-live-tab" : "")}
        aria-pressed={inMenu ? undefined : activeTab === tab.id}
        tabIndex={inMenu ? -1 : undefined}
        title={tab.label + badge}
        onClick={() => {
          closeDeliverable();
          selectRightTab(tab.id);
          // 选中后菜单卸载，焦点回触发器（带当前工具指示），不落到 body。
          if (inMenu) closeMoreMenu(true);
        }}
      >
        <span>{tab.label}</span>
        {countText && <span className="right-tab-count" aria-label={badge}>{countText}</span>}
        {!countText && dotTone && <span className={"tab-indicator " + dotTone} aria-label={badge} />}
      </button>
    );
  };
  const promotedBrowser = Boolean(browserState?.handoffRequired);
  const primaryRightTabs = RIGHT_TABS.filter(tab =>
    tab.id === "overview" || tab.id === "diff" || tab.id === "files" || (promotedBrowser && tab.id === "browser"),
  );
  const moreRightTabs = RIGHT_TABS.filter(tab => !primaryRightTabs.some(primary => primary.id === tab.id));
  const secondaryActive = moreRightTabs.some(tab => tab.id === activeTab);
  const rightTabsRef = useRef<HTMLDivElement>(null);
  const rightIndicator = useSlidingIndicator(
    rightTabsRef,
    ":scope > .right-tab.active",
    [activeTab, promotedBrowser, primaryRightTabs.length],
  );

  return (
    <>
      <aside id="right-work-panel" className="right-panel">
        {/* 工作面板导航 */}
        <div className="right-panel-heading">
          <div ref={rightTabsRef} className="right-tabs crea-sliding-tabs" onKeyDown={event => {
            focusAdjacentButton(event);
            if (moreOpen && event.defaultPrevented && document.activeElement !== moreTriggerRef.current) {
              setMoreOpen(false);
            }
          }}>
            <span
              className={`crea-sliding-indicator${rightIndicator.ready ? " is-ready" : ""}${!rightIndicator.visible ? " is-hidden" : ""}`}
              aria-hidden="true"
              style={{
                "--indicator-x": `${rightIndicator.left}px`,
                "--indicator-w": `${rightIndicator.width}px`,
              } as React.CSSProperties}
            />
            {primaryRightTabs.map(tab => renderRightTab(tab))}
            {moreRightTabs.length > 0 && (
              <div className="right-more-wrap" onBlur={event => {
                // 焦点移出菜单（含 Tab 到下一个控件）即关闭，不留悬空菜单。
                if (moreOpen && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setMoreOpen(false);
                }
              }}>
                <button
                  ref={moreTriggerRef}
                  type="button"
                  className={"right-tab right-more-trigger " + (secondaryActive ? "active" : "")}
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  onClick={() => {
                    setMoreOpen(open => !open);
                    if (!moreOpen) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".right-tools-menu .right-tab")?.focus());
                  }}
                  onKeyDown={event => {
                    if (event.key === "Escape" && moreOpen) {
                      event.preventDefault();
                      event.stopPropagation();
                      closeMoreMenu(true);
                    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !moreOpen) {
                      event.preventDefault();
                      setMoreOpen(true);
                      const last = event.key === "ArrowUp";
                      requestAnimationFrame(() => {
                        const items = document.querySelectorAll<HTMLButtonElement>(".right-tools-menu .right-tab");
                        items[last ? items.length - 1 : 0]?.focus();
                      });
                    }
                  }}
                >
                  <span>更多</span>{secondaryActive && <span className="tab-indicator live" aria-label="当前工具在更多菜单中" />}
                </button>
                {moreOpen && (
                  <div className="right-tools-menu" role="menu" aria-label="更多工作工具"
                    onKeyDown={event => {
                      if (event.key === "Escape") {
                        // Esc 分层：先关菜单并回焦触发器，stopPropagation 防同一次按键连抽屉一起关。
                        event.preventDefault();
                        event.stopPropagation();
                        closeMoreMenu(true);
                        return;
                      }
                      focusAdjacentButton(event, "vertical");
                    }}>
                    {moreRightTabs.map(tab => renderRightTab(tab, true))}
                  </div>
                )}
              </div>
            )}
          </div>
          <button type="button" className="icon-btn" aria-label="收起工作面板" title="收起工作面板" onClick={() => {
            toggleRightPanel();
            // 窄窗抽屉态触发器在 inert 标题栏中，解除 inert 后再恢复焦点。
            restoreFocusAfterRender(() =>
              document.querySelector<HTMLButtonElement>(".panel-switch"));
          }}>
            <X size={16} />
          </button>
        </div>

        {selectedTab === "files" && <div className="right-content" hidden={!!deliverable}>
          {activeSession ? <FileCatalogPanel key={activeSession.id} sessionId={activeSession.id} /> : "选择会话后查看产物"}
        </div>}
        <div className="right-content" key={deliverable ? "file" : "tabs"} hidden={rightTab === "files"}>
          {deliverable && <DeliverablePanel key={deliverableSelectionKey(deliverable)} file={deliverable} close={closeDeliverable} />}
          {rightTab === "overview" && !activeSession && (
            <section className="session-overview-page overview-empty" aria-label="当前会话概览">
              <h3>还没有活动会话</h3>
              <p>新建或选择一个会话后，这里会汇总状态、步骤、变更与费用。</p>
              <button type="button" className="btn btn-accent" onClick={() => void createSession()}>
                新建会话
              </button>
            </section>
          )}
          {rightTab === "overview" && activeSession && (
            <SessionOverviewPanel
              status={overviewStatus}
              tone={overviewStatusTone(overviewStatus)}
              failureActionLabel={overviewFailureLabel}
              onFailure={openOverviewFailure}
              harnessLabel={resolveHarnessDisplayMeta(activeHarness, harnesses).shortLabel}
              modelLabel={overviewModel}
              workspaceName={activeSession.workspaceName}
              permissionLabel={resolvePermissionModeMeta(activePermissionMode).label}
              synced={synced}
              context={synced && sessionStats.lastContextTokens > 0 && sessionStats.contextWindow > 0
                ? {
                    used: sessionStats.lastContextTokens,
                    window: sessionStats.contextWindow,
                    estimated: Boolean(sessionStats.contextEstimated),
                  }
                : undefined}
              steps={sessionStats.steps}
              rounds={sessionStats.rounds}
              changedFiles={diffTimeline.totalFiles}
              cost={formatMultiCurrencyCostSummary(sessionStats.sessionCostSummary, costDisplay)}
              queueCount={messageQueue?.items.length ?? 0}
              queuePaused={Boolean(messageQueue?.paused)}
              approvalCount={pendingApprovals.length}
              recoveryCount={activityStale ? 0 : activity?.recoveryCount ?? 0}
              handoff={Boolean(browserState?.handoffRequired)}
              tasks={overviewTasks}
              onRecheckApprovals={runtimeStatus === "online" && !loadingSessionData && approvalLoadState === "error" ? recheckApprovals : undefined}
              onApprovals={() => {
                setSourceTask(null);
                if (overlay) toggleRightPanel();
                requestAnimationFrame(() => {
                  const card = document.querySelector<HTMLElement>(".approval-card-dock");
                  if (!card) pushToast("审批状态已变化，请重新核对", "info");
                  card?.scrollIntoView({ block: "nearest" });
                  card?.focus({ preventScroll: true });
                });
              }}
              onReview={() => selectRightTab("review")}
              onBrowser={() => selectRightTab("browser")}
              onOrchestration={() => selectRightTab("orchestration")}
              onDiff={() => selectRightTab("diff")}
              onFiles={() => selectRightTab("files")}
            />
          )}
          {/* Tab 1: 代码与 Diff（完整对接 /snapshots 与撤销接口） */}
          {rightTab === "diff" && (
            <>
              {activeSession && <RecoveryPanel key={"recovery-" + activeSession.id} sessionId={activeSession.id} />}
              {activeSession && (
                <button type="button" key={"overview-strip-" + activeSession.id}
                  className="overview-status-strip" onClick={() => selectRightTab("overview")}>
                  <span>会话概览</span>
                  <span className={overviewStatus === "运行中" || overviewStatus === "空闲" ? "" : "needs-action"}>
                    {overviewStatus}
                  </span>
                  <span aria-hidden="true">→</span>
                </button>
              )}
              <div className="change-heading">
                <strong>会话变更</strong>
                <span>{diffTimeline.totalFiles} 条记录 · {diffTimeline.groups.length} 组</span>
                <button type="button" className="icon-btn" title="刷新记录" aria-label="刷新记录"
                  disabled={!activeSession} onClick={() =>
                    void Promise.all([refreshSnapshots(), refreshCheckpoints(), refreshSessionTasks()])
                  }><RefreshCw size={15} /></button>
              </div>
              {deliveryCard.status !== "empty" && (
                <div className={`panel-card delivery-card delivery-tone-${deliveryCard.tone} anim-in`}>
                  {deliveryCard.status !== "unverified" && <div className="delivery-card-head">
                    <div>
                      <div className="delivery-card-title-row">
                        <span className={`delivery-badge delivery-badge-${deliveryCard.tone}`}>{deliveryCard.badgeText}</span>
                        <strong>{deliveryCard.headline}</strong>
                      </div>
                      <div className="delivery-card-detail">{deliveryCard.detail}</div>
                    </div>
                  </div>}
                  <details className="delivery-context" key={activeSession?.id}
                    onToggle={event => setShowDeliveryPaths(event.currentTarget.open)}>
                    <summary>{deliveryCard.status === "unverified" ? deliveryCard.headline : "验证说明与相关路径"}</summary>
                    {deliveryCard.status === "unverified" && <p>{deliveryCard.detail}</p>}
                    <p>{deliveryCard.externalEditNote}</p>
                    {showDeliveryPaths && deliveryCard.changedFiles.length > 0 && <div className="delivery-file-chips">
                      {deliveryCard.changedFiles.map(path => <FileLink key={path} path={path} />)}
                    </div>}
                  </details>

                  {deliveryCard.latestAction && (
                    <div className="delivery-card-action">
                      <div className="delivery-meta-row">
                        <span>动作：{deliveryCard.latestAction.actionLabel}</span>
                        {deliveryCard.latestAction.workingDir && (
                          <span title={deliveryCard.latestAction.workingDir}>
                            目录：{deliveryCard.latestAction.workingDir}
                          </span>
                        )}
                        {deliveryCard.latestAction.jdkVersion && (
                          <span>JDK：{deliveryCard.latestAction.jdkVersion}</span>
                        )}
                        {deliveryCard.latestAction.exitCode !== null && (
                          <span>退出码：{deliveryCard.latestAction.exitCode}</span>
                        )}
                      </div>
                      {deliveryCard.latestAction.commandPreview && (
                        <div className="project-action-cmd">{deliveryCard.latestAction.commandPreview}</div>
                      )}
                    </div>
                  )}

                  {deliveryCard.failureExcerpt && (
                    <div className="delivery-log-section">
                      <button
                        type="button"
                        className="btn btn-subtle"
                        style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                        onClick={() => setDeliveryLogExpanded((v) => !v)}
                      >
                        {deliveryLogExpanded ? "收起失败摘要 ▲" : "展开失败摘要 ▼"}
                      </button>
                      {deliveryLogExpanded && (
                        <pre className="delivery-log-pre">{deliveryCard.failureExcerpt}</pre>
                      )}
                    </div>
                  )}

                </div>
              )}

              <div className="change-list">
                {diffTimeline.groups.length === 0 ? (
                  <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)", lineHeight: 1.6 }}>
                    暂无变更。Agent 修改文件后，可在这里对比、采纳或回滚。
                  </div>
                ) : (
                  diffTimeline.groups.map((grp, index) => {
                    const expanded = expandedGroups[grp.key] ?? index === 0;
                    return <DiffGroup key={`${activeSession?.id}:${grp.key}`} sessionId={activeSession?.id}
                      group={grp} engine={resolveHarnessDisplayMeta(grp.harnessId, harnesses).shortLabel}
                      expanded={expanded} focused={focusedTurnId === `${grp.source}:${grp.turnId}:${grp.key}`}
                      selectedKey={selectedDiffKey} busy={busyRevertId !== null}
                      worktreeActions={grp.taskId && managedTasks.has(grp.taskId) ? worktreeActions(grp) : undefined}
                      onToggle={() => setExpandedGroups(prev => ({ ...prev, [grp.key]: !expanded }))}
                      onSelect={setSelectedDiffKey}
                      onRevert={item => {
                        if (grp.source === "worktree_task") return;
                        if (item) void handleRevertSingleItem(item);
                        else void handleRevertTurnGroup({ ...grp, source: grp.source });
                      }} />;
                  })
                )}
                {diffTimeline.groups.length > 1 && <p className="change-note">同一路径可能有多条记录，撤销前请核对来源和轮次。</p>}
              </div>
            </>
          )}

          {/* Tab 2: 表格与图表（真实数据表 + ECharts 图表 + 导出 .xlsx） */}
          {rightTab === "table" && (
            <div className="panel-card result-panel anim-in">
              <div className="panel-title">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {activeTable?.title ?? "表格与图表预览"}
                </span>
                {activeTable && (
                  <button
                    type="button"
                    className="btn result-export"
                    title={tablePage.status || tablePage.preview ? "正在加载数据" : `按当前筛选与排序导出全部 ${remote?.indices.length ?? localRows.length} 行 (.xlsx)`}
                    disabled={exportingExcel || !activeSession || !!tablePage.status || !!tablePage.preview}
                    onClick={() => void handleExportExcel()}
                  >
                    <Download size={16} />{exportingExcel ? "导出中…" : "导出 Excel"}
                  </button>
                )}
              </div>

              {!activeTable ? (
                <div className="phase-placeholder">
                  <strong style={{ color: "var(--text-primary)" }}>尚未生成结构化表格</strong>
                  <p>
                    在对话中添加 Excel 或 CSV 文件，请 Agent 汇总分析。结果可在这里筛选、排序和导出。
                  </p>
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {tablePreviews.length > 1 && (
                    <div className="preview-switcher">
                      <span style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>切换表格：</span>
                      <Select
                        className="form-select"
                        style={{ flex: 1, padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                        value={safeTableIdx}
                        onChange={(e) => {
                          setSelectedTableIndex(Number(e.target.value));
                          setLastExcelPath(null);
                          setSortState(null);
                          setTableSearch("");
                          setFullChartKey(null);
                        }}
                      >
                        {tablePreviews.map((tbl, idx) => (
                          <Select.Option key={idx} value={idx}>
                            #{idx + 1} {tbl.title} ({tbl.rowCount ?? tbl.rows.length} 行)
                          </Select.Option>
                        ))}
                      </Select>
                    </div>
                  )}

                  <p className="table-export-scope" role="status">
                    <strong>导出范围</strong>
                    当前筛选与排序后的源表全部 {remote?.indices.length ?? localRows.length} 行
                    {chartSearch ? `；图表当前${showFullChart ? "查看全表" : "跟随筛选"}` : "；图表查看全表"}
                  </p>

                  <div className="table-filter-presets" aria-label="表格筛选预设">
                    <div className="table-filter-preset-save">
                      <BookmarkPlus size={14} aria-hidden="true" />
                      <input
                        className="form-input"
                        aria-label="筛选预设名称"
                        value={tablePresetName}
                        maxLength={40}
                        placeholder="给当前筛选、排序和图表命名"
                        onChange={event => setTablePresetName(event.target.value)}
                        onKeyDown={event => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            saveTablePreset();
                          }
                        }}
                      />
                      <button type="button" className="btn btn-subtle" onClick={saveTablePreset}>
                        保存当前
                      </button>
                    </div>
                    {activeTablePresets.length > 0 && (
                      <div className="table-filter-preset-list">
                        {activeTablePresets.map(preset => (
                          <span key={preset.id} className="table-filter-preset-chip">
                            <button type="button" title="应用此预设" onClick={() => applyTablePreset(preset.id)}>
                              {preset.name}
                            </button>
                            <button
                              type="button"
                              aria-label={`删除预设 ${preset.name}`}
                              onClick={() => setTablePresets(current => current.filter(item => item.id !== preset.id))}
                            >
                              <X size={11} aria-hidden="true" />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {lastExcelPath && (
                    <div role="status" className="export-path-banner" title={lastExcelPath}>
                      ✓ 已导出 Excel：<FileLink path={lastExcelPath}>{lastExcelPath.split(/[\\/]/u).pop()}</FileLink>
                    </div>
                  )}

                  {!tablePage.preview && resolvedChart && (
                    <React.Suspense fallback={<div className="table-chart-loading" role="status">正在加载图表…</div>}>
                      <EChartsTablePreview
                        table={activeTable}
                        chart={resolvedChart}
                        rows={chartRows}
                        numericColumns={chartNumericColumns}
                        type={resolvedChart.type}
                        range={chartRange}
                        filterActive={Boolean(chartSearch)}
                        loading={chartLoading}
                        onTypeChange={type => updateTableChart({ type })}
                        onLabelKeyChange={labelKey => updateTableChart({ labelKey })}
                        onValueKeyChange={valueKey => updateTableChart({ valueKey })}
                        onRangeChange={range => setFullChartKey(range === "all" ? chartFilterKey : null)}
                      />
                    </React.Suspense>
                  )}

                  <div className="table-toolbar">
                    <input
                      type="text"
                      className="form-input"
                      value={tableSearch}
                      onChange={(e) => {
                        setTableSearch(e.target.value);
                        setFullChartKey(null);
                      }}
                      placeholder="搜索表格" aria-label="搜索表格单元格内容"
                    />
                    <span>
                      {tablePage.status || tablePage.preview ? "…" : remote?.indices.length ?? localRows.length}/{activeTable.rowCount ?? activeTable.rows.length} 行
                    </span>
                  </div>

                  {tablePage.status}
                  {tablePage.controls}
                  <div className="data-table-wrap" key={tablePage.page}>
                    <table className="data-table">
                      <thead>
                        <tr>
                          {activeTable.columns.map((col) => {
                            const isSorted = sortState?.column === col;
                            return (
                              <th key={col} className={numericSet.has(col) ? "num" : undefined}
                                aria-sort={isSorted ? (sortState.dir === "asc" ? "ascending" : "descending") : undefined}>
                                <button
                                  type="button"
                                  className="table-sort-btn"
                                  onClick={() => handleToggleSort(col)}
                                  title="点击切换升序 / 降序"
                                >
                                  <span>{col}</span>
                                  <span className="sort-ind">
                                    {!isSorted ? <ArrowUpDown size={13} /> : sortState.dir === "asc" ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
                                  </span>
                                </button>
                              </th>
                            );
                          })}
                        </tr>
                      </thead>
                      <tbody>
                        {tablePage.status ? null : visibleRows.length === 0 ? (
                          <tr>
                            <td colSpan={Math.max(1, activeTable.columns.length)} className="table-empty-cell">
                              当前搜索条件下无匹配数据行
                            </td>
                          </tr>
                        ) : (
                          visibleRows.map((row, rIdx) => (
                            <tr key={rIdx}>
                              {activeTable.columns.map((col) => {
                                const val = row[col];
                                const isNum = numericSet.has(col) && toFiniteNumber(val) !== null;
                                return (
                                  <td
                                    key={col}
                                    className={isNum ? "num" : undefined}
                                    title={formatCellText(val)}
                                  >
                                    {formatCellText(val)}
                                  </td>
                                );
                              })}
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Tab 3: 评审清单（高危/中危/边界/测试分组 + 勾选进度 + 手动追加 + 导出 Word） */}
          {rightTab === "review" && (
            <div className="panel-card result-panel anim-in">
              <div className="panel-title">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {activeReview ? activeReview.title : "需求评审复核清单"}
                </span>
                <button
                  type="button"
                  className="btn result-export"
                  title="导出完整评审清单 (.docx)，含未完成项"
                  disabled={!activeReview || exportingWord || savingReview || !activeSession}
                  onClick={() => void handleExportWord()}
                >
                  <Download size={16} />{exportingWord ? "导出中…" : "导出 Word"}
                </button>
              </div>

              {activeReview && (
                <p style={{ color: "var(--text-secondary)", fontSize: "var(--ui-font-sm)", marginBottom: 8 }}>
                  {savingReview ? "正在保存…" : "更改自动保存到当前会话"}
                </p>
              )}
              {reviewChecklists.length > 1 && (
                <div className="preview-switcher" style={{ marginBottom: 10 }}>
                  <span style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>切换清单：</span>
                  <Select
                    className="form-select"
                    style={{ flex: 1, padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                    value={safeReviewIdx}
                    onChange={(e) => setSelectedReviewIndex(Number(e.target.value))}
                  >
                    {reviewChecklists.map((rev, idx) => (
                      <Select.Option key={idx} value={idx}>
                        #{idx + 1} {rev.title} ({rev.items.length} 项)
                      </Select.Option>
                    ))}
                  </Select>
                </div>
              )}

              {lastWordPath && (
                <div role="status" className="export-path-banner" style={{ marginBottom: 10 }} title={lastWordPath}>
                  ✓ 已导出 Word：<FileLink path={lastWordPath}>{lastWordPath.split(/[\\/]/u).pop()}</FileLink>
                </div>
              )}

              {activeReview ? (
                <>
                  {activeReview.summary && (
                    <div className="review-summary-box">{activeReview.summary}</div>
                  )}

                  <div className="review-progress-wrap">
                    <div className="review-progress-meta">
                      <span>复核进度</span>
                      <span>已完成 {reviewStats.done} / {reviewStats.total} · {reviewStats.percent}%</span>
                    </div>
                    <div className="review-progress-track">
                      <div
                        className="review-progress-fill"
                        style={{ width: `${reviewStats.percent}%` }}
                      />
                    </div>
                  </div>
                  {reviewWriteFailure?.checklistId === activeReview.checklistId && (
                    <div role="alert" className="review-write-failure">
                      <span>保存失败，已保留原勾选状态，未把未落盘的更改计入完成数。</span>
                      <button
                        type="button"
                        className="btn btn-subtle"
                        disabled={savingReview}
                        onClick={() => {
                          const index = reviewChecklists.findIndex(list =>
                            list.checklistId === reviewWriteFailure.checklistId);
                          if (index >= 0) {
                            void saveReviewToggle(reviewWriteFailure.checklistId, index, reviewWriteFailure.itemId);
                          }
                        }}
                      >
                        {savingReview ? "正在重试…" : "重试保存"}
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <div className="phase-placeholder" style={{ marginBottom: 10 }}>
                  <strong style={{ color: "var(--text-primary)" }}>尚未生成结构化评审清单</strong>
                  <p>
                    在对话中提交需求文档，或在下方手动添加条目。评审清单可导出为 Word。
                  </p>
                </div>
              )}

              {/* 手动追加复核条目 */}
              <form onSubmit={handleAddCheck} className="review-add-form">
                <Select
                  className="form-select"
                  style={{ width: 78, padding: "5px 6px", fontSize: "var(--ui-font-detail)" }}
                  value={newItemLevel}
                  onChange={(e) => setNewItemLevel(e.target.value as ReviewItemLevel)}
                >
                  {REVIEW_LEVELS.map((lv) => (
                    <Select.Option key={lv} value={lv}>
                      {lv}
                    </Select.Option>
                  ))}
                </Select>
                <input
                  className="form-input"
                  aria-label="补充检查项"
                  value={newItemText}
                  maxLength={16000}
                  disabled={!activeSession || savingReview}
                  onChange={(e) => setNewItemText(e.target.value)}
                  placeholder={activeSession ? "补充检查项" : "请先创建或选择会话"}
                />
                <button type="submit" disabled={!activeSession || savingReview || !newItemText.trim()} className="btn btn-subtle" style={{ padding: "5px 10px" }}>
                  添加
                </button>
              </form>

              {activeReview && reviewStats.grouped.length > 0 && (
                <div className="review-groups">
                  {reviewStats.grouped.map((grp) => {
                    const grpDone = grp.items.filter((i) => i.done).length;
                    return (
                      <div key={grp.level} className="review-group-card">
                        <div className="review-group-head">
                          <span className={`review-level-badge ${REVIEW_LEVEL_CLASS[grp.level]}`}>
                            {grp.level}
                          </span>
                          <span className="review-count">
                            {grpDone}/{grp.items.length}
                          </span>
                        </div>
                        <div className="review-group-items">
                          {grp.items.map((item) => (
                            <label key={item.id} className="review-item-row">
                              <input
                                type="checkbox"
                                checked={item.done}
                                disabled={savingReview}
                                onChange={() => void saveReviewToggle(
                                  activeReview.checklistId,
                                  safeReviewIdx,
                                  item.id,
                                )}
                              />
                              <span className={`review-item-text ${item.done ? "done" : ""}`}>
                                {item.text}
                              </span>
                            </label>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Tab 4: 双会话工作浏览器与人工接管面板 */}
          {rightTab === "browser" && (
            <div className="browser-panel-stack anim-in">
              {/* work-browser 插件未启用温和提示 */}
              {workBrowserPlugin && !workBrowserPlugin.enabled && (
                <div className="browser-plugin-notice">
                  <span>
                    内置插件 <code>work-browser</code> 当前未启用，Agent 将无法调用浏览器工具（您仍可手动预览）。
                  </span>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "2px 8px", fontSize: "var(--ui-font-xs)", flexShrink: 0 }}
                    onClick={() => openSettings("plugins")}
                  >
                    去启用
                  </button>
                </div>
              )}

              {/* 人工接管横幅（收到 browser_handoff_required 时置顶醒目展示） */}
              {browserState?.handoffRequired && (
                <div className="browser-handoff-banner" role="alert">
                  <div className="browser-handoff-head">
                    <strong>🔐 需要人工接管操作</strong>
                    <span className="source-tag team">
                      {browserState.mode === "work" ? "持久化工作区" : "隔离临时区"}
                    </span>
                  </div>
                  <div className="browser-handoff-reason">
                    {browserState.handoffReason || "检测到登录、二次验证或人机校验页面，请在独立浏览器窗口中完成操作。"}
                  </div>
                  {browserState.url && (
                    <div className="browser-handoff-url" title={browserState.url}>
                      {browserState.url}
                    </div>
                  )}
                  <div className="browser-handoff-actions">
                    <button
                      type="button"
                      className="btn btn-accent"
                      style={{ flex: 1, justifyContent: "center" }}
                      disabled={browserBusy}
                      onClick={() => void resolveBrowserHandoff("resume")}
                    >
                      ✅ 已完成操作，交还给 Agent
                    </button>
                    <button
                      type="button"
                      className="btn btn-subtle"
                      disabled={browserBusy}
                      onClick={() => void toggleBrowserVisibility(true)}
                      title="置顶显示独立工作浏览器窗口"
                    >
                      前置窗口
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={browserBusy}
                      onClick={() => void resolveBrowserHandoff("cancel")}
                    >
                      ✕ 取消接管
                    </button>
                  </div>
                </div>
              )}

              {/* 模式切换与地址栏控制台 */}
              <div className="panel-card">
                <div className="panel-title">
                  <span>双会话 CDP 工作浏览器</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span
                      className={`source-tag ${
                        browserState?.supported === false ? "" : browserState?.isOpen ? "builtin" : ""
                      }`}
                    >
                      {browserState?.supported === false
                        ? "当前壳不支持"
                        : browserState?.isOpen
                          ? browserState.isVisible
                            ? "窗口已显示"
                            : "后台运行中"
                          : "未启动"}
                    </span>
                    <button
                      type="button"
                      className="btn btn-subtle"
                      style={{ padding: "2px 7px", fontSize: "var(--ui-font-xs)" }}
                      disabled={!activeSession || browserBusy}
                      onClick={() => void refreshBrowserState()}
                      title="同步最新浏览器状态"
                    >
                      同步
                    </button>
                  </div>
                </div>

                <label className="browser-preference-toggle">
                  <input
                    type="checkbox"
                    checked={activeSession?.preferWorkBrowser === true}
                    disabled={!activeSession || savingWorkBrowserPreference}
                    onChange={(event) => void setWorkBrowserPreference(event.currentTarget.checked)}
                  />
                  <span>优先使用 CreaOne 工作浏览器</span>
                </label>
                <p className="browser-preference-note">
                  按会话保存，从下一条普通消息起生效。不限制其它工具，也不改变审批。
                  {activeSession && browserState?.supported === false ? " 当前运行环境不提供工作浏览器。"
                    : activeSession && !activeHarnessInfo.capabilities.supportsOfficeAndBrowser
                      ? " 当前 Agent 未报告工作浏览器工具支持。" : ""}
                </p>

                {/* 双会话模式切换分段开关 */}
                <div className="browser-mode-switch" onKeyDown={focusAdjacentButton} role="tablist" aria-label="浏览器会话隔离模式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedBrowserMode === "work"} tabIndex={selectedBrowserMode === "work" ? 0 : -1}
                    className={`browser-mode-btn ${selectedBrowserMode === "work" ? "active" : ""}`}
                    disabled={browserBusy || Boolean(browserState?.handoffRequired)}
                    onClick={() => handleSwitchBrowserMode("work")}
                  >
                    <span>🏢 持久化工作区</span>
                    <span className="browser-mode-sub">persist:creaone-work · 免重登</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedBrowserMode === "ephemeral"} tabIndex={selectedBrowserMode === "ephemeral" ? 0 : -1}
                    className={`browser-mode-btn ${selectedBrowserMode === "ephemeral" ? "active" : ""}`}
                    disabled={browserBusy || Boolean(browserState?.handoffRequired)}
                    onClick={() => handleSwitchBrowserMode("ephemeral")}
                  >
                    <span>🕵️ 隔离临时区</span>
                    <span className="browser-mode-sub">ephemeral · 关闭即销毁</span>
                  </button>
                </div>

                {/* 地址输入与打开表单 */}
                <form onSubmit={handleOpenBrowserSubmit} className="browser-url-form">
                  <input
                    type="text"
                    className="form-input"
                    style={{ flex: 1, fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-sm)" }}
                    value={browserUrlInput}
                    onFocus={() => setEditingBrowserUrl(true)}
                    onBlur={() => setEditingBrowserUrl(false)}
                    onChange={(e) => setBrowserUrlInput(e.target.value)}
                    placeholder="输入 http:// 或 https:// 网址，例如 https://github.com"
                  />
                  <button
                    type="submit"
                    className="btn btn-accent"
                    disabled={browserBusy || !browserUrlInput.trim()}
                  >
                    {browserBusy ? "处理中…" : "打开"}
                  </button>
                </form>

                {/* 受控快捷操作栏 */}
                <div className="browser-controls-row">
                  <button
                    type="button"
                    className="btn btn-subtle"
                    disabled={browserBusy}
                    onClick={() => void observeBrowser(selectedBrowserMode)}
                    title="通过 CDP 抓取最新高清截图与页面语义元素"
                  >
                    🔄 刷新观察
                  </button>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    disabled={browserBusy || !activeSession || browserModeMismatch}
                    onClick={() => void toggleBrowserVisibility()}
                    title={browserModeMismatch ? "模式切换同步中" : undefined}
                  >
                    {browserState?.isVisible ? "🙈 隐藏窗口" : "👁 显示窗口"}
                  </button>
                  {browserState?.isOpen && !browserModeMismatch && !browserState.handoffRequired && (
                    <button
                      type="button"
                      className="btn btn-subtle"
                      disabled={browserBusy}
                      onClick={() => void closeBrowserPage()}
                      title={
                        browserState.mode === "work"
                          ? "关闭当前网页窗口并保留持久化登录态"
                          : "关闭当前临时网页并清理临时分区"
                      }
                    >
                      ✕ 关闭网页
                    </button>
                  )}
                  {browserState?.lastObservationId && !browserModeMismatch && (
                    <>
                      <button
                        type="button"
                        className="btn btn-subtle"
                        disabled={browserBusy}
                        onClick={() =>
                          void actBrowser({
                            observationId: browserState.lastObservationId!,
                            action: "back"
                          })
                        }
                        title="基于当前 observationId 执行受控后退"
                      >
                        ← 后退
                      </button>
                      <button
                        type="button"
                        className="btn btn-subtle"
                        disabled={browserBusy}
                        onClick={() =>
                          void actBrowser({
                            observationId: browserState.lastObservationId!,
                            action: "reload"
                          })
                        }
                        title="基于当前 observationId 执行受控重载"
                      >
                        ↻ 重载
                      </button>
                    </>
                  )}
                  {!confirmClearWork ? (
                    <button
                      type="button"
                      className="btn btn-subtle"
                      style={{ marginLeft: "auto" }}
                      disabled={browserBusy}
                      onClick={() => setConfirmClearWork(true)}
                      title="清空 persist:creaone-work 持久化分区的 Cookie 与存储"
                    >
                      🧹 清空工作区登录态
                    </button>
                  ) : (
                    <div className="browser-clear-confirm">
                      <span>确认清空持久化 Cookie？</span>
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{ padding: "2px 8px", fontSize: "var(--ui-font-xs)" }}
                        disabled={browserBusy}
                        onClick={() => {
                          setConfirmClearWork(false);
                          void clearWorkBrowserStorage();
                        }}
                      >
                        确认清空
                      </button>
                      <button
                        type="button"
                        className="btn btn-subtle"
                        style={{ padding: "2px 7px", fontSize: "var(--ui-font-xs)" }}
                        onClick={() => setConfirmClearWork(false)}
                      >
                        取消
                      </button>
                    </div>
                  )}
                </div>

                {browserState && !browserState.supported && (
                  <div className="browser-error-box">
                    当前运行于非 Electron 桌面壳或无窗口测试模式，真实工作浏览器窗口不可用。请在桌面端打开 CreaOne 后使用。
                  </div>
                )}

                {browserState?.error && (
                  <div className="browser-error-box">
                    <strong>最近错误：</strong>
                    {browserState.error}
                  </div>
                )}

                {browserState?.lastAction && (
                  <div
                    className={`browser-receipt-box ${browserState.lastAction.state}`}
                    data-testid="browser-action-receipt"
                  >
                    <strong>最近动作回执：</strong>
                    {browserReceiptText(browserState.lastAction)}
                  </div>
                )}
              </div>

              {/* 高清截图实时预览框 */}
              <div className="panel-card">
                <div className="panel-title">
                  <span>实时观察预览</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {browserState?.lastObservationId && (
                      <span
                        className="browser-obs-chip"
                        title={`完整 observationId: ${browserState.lastObservationId}`}
                      >
                        obs:{browserState.lastObservationId.slice(0, 8)}
                      </span>
                    )}
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-caption)", color: "var(--text-muted)" }}>
                      {formatBrowserUpdatedAt(browserState?.updatedAt)}
                    </span>
                  </div>
                </div>

                <div className="browser-meta-strip">
                  <span className={`source-tag ${browserState?.mode === "ephemeral" ? "team" : "builtin"}`}>
                    {browserState?.mode === "ephemeral" ? "🕵️ 隔离临时区" : "🏢 持久化工作区"}
                  </span>
                  <span className="browser-meta-title" title={browserState?.title || "未命名页面"}>
                    {browserState?.title || "尚未打开页面"}
                  </span>
                </div>
                {browserState?.url && (
                  <div className="browser-meta-url" title={browserState.url}>
                    {browserState.url}
                  </div>
                )}

                {browserState?.screenshotDataUrl ? (
                  <button
                    type="button"
                    className="browser-shot-frame"
                    onClick={() => setPreviewZoomOpen(true)}
                    title="点击放大查看高清截图"
                  >
                    <img
                      src={browserState.screenshotDataUrl}
                      alt={browserState.title || "工作浏览器实时观察截图"}
                      className="browser-shot-img"
                    />
                    <span className="browser-shot-zoom-tip">点击放大</span>
                  </button>
                ) : (
                  <div className="phase-placeholder" style={{ padding: "14px 12px" }}>
                    <strong style={{ color: "var(--text-primary)" }}>暂无页面截图预览</strong>
                    <p>
                      在上方输入 <code>https://</code> 网址并点击「打开」，或点击「刷新观察」通过 CDP 抓取高清页面截图与可交互语义元素。
                    </p>
                  </div>
                )}
              </div>

              {/* 可折叠页面语义交互元素清单 */}
              <div className="panel-card">
                <button
                  type="button"
                  className="browser-elements-toggle"
                  onClick={() => setElementsCollapsed((prev) => !prev)}
                >
                  <span>
                    页面语义交互元素 ({browserState?.elements.length ?? 0})
                  </span>
                  <span style={{ fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
                    {elementsCollapsed ? "▸ 展开" : "▾ 收起"}
                  </span>
                </button>

                {!elementsCollapsed && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {(browserState?.elements.length ?? 0) > 0 && (
                      <input
                        type="text"
                        className="form-input"
                        style={{ padding: "4px 8px", fontSize: "var(--ui-font-detail)" }}
                        value={elementFilter}
                        onChange={(e) => setElementFilter(e.target.value)}
                        placeholder="按 targetId / role / 名称过滤语义元素…"
                      />
                    )}

                    {filteredBrowserElements.length === 0 ? (
                      <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)", padding: "4px 2px" }}>
                        {(browserState?.elements.length ?? 0) === 0
                          ? "暂无语义交互元素，打开网页或点击「刷新观察」后自动采集 AXTree。"
                          : "当前筛选条件下无匹配元素。"}
                      </div>
                    ) : (
                      <div className="browser-elements-list">
                        {filteredBrowserElements.map((el) => (
                          <div key={el.targetId} className="browser-element-row">
                            <div className="browser-element-top">
                              <span className="browser-el-id">{el.targetId}</span>
                              <span className="browser-el-role">{el.role || el.tag}</span>
                              <span className="browser-el-tag">&lt;{el.tag}&gt;</span>
                              {el.disabled && <span className="browser-el-disabled">禁用</span>}
                            </div>
                            <div className="browser-el-name" title={el.name || "(无文本名称)"}>
                              {el.name || <span style={{ color: "var(--text-muted)" }}>(无可见标签)</span>}
                            </div>
                            {el.valuePreview && (
                              <div className="browser-el-val" title={el.valuePreview}>
                                值预览：{el.valuePreview}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Tab 5: 实时编排拓扑与全屏指挥台联动 */}
          {rightTab === "orchestration" && hasOverview && (
            <div className="overview-heading">
              <strong>任务进度</strong>
              <div className="workbench-switch" role="group" aria-label="编排视图">
                <button type="button" aria-pressed={!showTopology} onClick={() => setTopologyFor(null)}>验收概览</button>
                <button type="button" aria-pressed={showTopology} onClick={() => setTopologyFor(overviewKey ?? null)}>执行拓扑</button>
              </div>
            </div>
          )}
          {rightTab === "orchestration" && !showTopology && activeSession && (
            <div className="workflow-overview" key={activeSession.id}>
              {latestWorkflowRun && <WorkflowOverview key={latestWorkflowRun.id} run={latestWorkflowRun} title={activeSession.title}
                approval={workflowApprovalAttention.label} onTopology={() => setTopologyFor(latestWorkflowRun.id)}
                onStudio={nodeId => openWorkflowDiagnostics(latestWorkflowRun.id, nodeId)} />}
              {worktrees.map(group => (
                <section key={group.key}>
                  <header><strong>工作树改动 · {group.items.length}</strong>
                    <button type="button" onClick={() => openWorktreeDiff(group.items[0].key)}>查看差异 ↗</button>
                  </header>
                  <small>会话子任务 · {group.taskRole} · {group.worktreeBranch}</small>
                  {group.items.map(item => (
                    <button type="button" key={item.key} className="overview-file" onClick={() => openWorktreeDiff(item.key)}>
                      <ChangePath path={item.filePath} additions={item.additions} deletions={item.deletions} />
                    </button>
                  ))}
                  <p>{group.taskOutOfScopeFiles?.length
                    ? `越界改动已阻断送审与合并 · ${group.taskOutOfScopeFiles.join("、")}`
                    : group.taskDraft ? draftSubmittedLabel(group.taskDraft) + " · 尚未合并"
                    : "送审只冻结候选，合并需要单独确认。"}</p>
                  {worktreeActions(group)}
                </section>
              ))}
              <RelatedFiles key={activeSession.id} sessionId={activeSession.id} onFiles={() => selectRightTab("files")} />
            </div>
          )}
          {rightTab === "orchestration" && showTopology && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="panel-card">
                <div className="panel-title">
                  <span>⚡ 实时编排拓扑</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {latestWorkflowRun && (
                      <>
                        <span
                          className={`workflow-status-pill tone-${resolveWorkflowStatusMeta(latestWorkflowRun.status, latestWorkflowRun.haltReason).tone}`}
                        >
                          {resolveWorkflowStatusMeta(latestWorkflowRun.status, latestWorkflowRun.haltReason).label}
                        </span>
                        {workflowApprovalAttention.active && (
                          <span className="workflow-status-pill tone-approval">
                            {workflowApprovalAttention.label}
                          </span>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      className="btn btn-accent"
                      style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                      onClick={() =>
                        openOrchestratorStudio(latestWorkflowRun ? "runtime" : "design")
                      }
                    >
                      ↗ 放大至全屏指挥台
                    </button>
                  </div>
                </div>

                {latestWorkflowRun ? (
                  <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)", lineHeight: 1.5 }}>
                    <div>
                      <strong style={{ color: "var(--text-primary)" }}>
                        {resolveWorkflowCurrentPhaseLabel(
                          latestWorkflowRun.currentPhase,
                          latestWorkflowRun.status
                        )}
                      </strong>
                      {latestWorkflowRun.round > 0 && (
                        <span style={{ marginLeft: 6, fontFamily: "var(--font-mono)" }}>
                          (第 {latestWorkflowRun.round} 轮)
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        marginTop: 3,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap"
                      }}
                      title={latestWorkflowRun.prompt}
                    >
                      目标：{latestWorkflowRun.prompt}
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)", lineHeight: 1.5 }}>
                    当前会话尚未启动闭环流水线，以下为当前激活编排图「
                    <strong style={{ color: "var(--text-primary)" }}>{miniDisplayGraph.name}</strong>
                    」结构预览。在对话输入 <code>/orchestrate</code> 即可启动。
                  </div>
                )}
              </div>

              <div className="mini-topo-box">
                {(() => {
                  const renderMiniNode = (nodeId: string) => {
                    const node = miniDisplayGraph.nodes.find((n) => n.id === nodeId);
                    if (!node) return null;
                    const vis = miniVisualProjection.nodeVisuals[node.id];
                    const st = vis?.status ?? "idle";
                    const isWaitingApproval = Boolean(vis?.waitingApproval);
                    const eng = resolveStudioEngineColor(node.harnessId, harnesses);
                    const badge =
                      isWaitingApproval
                        ? "⏳ 审批"
                        : vis?.queued
                          ? "○ 排队"
                          : st === "running"
                            ? "● 运行"
                            : st === "waiting"
                              ? "⏳ 审批"
                              : st === "done"
                                ? "✓"
                                : st === "failed"
                                  ? "✕ 问题"
                                  : "待命";
                    return (
                      <button
                        key={node.id}
                        type="button"
                        className={`mini-node ${isWaitingApproval ? "waiting" : st}`}
                        onClick={() =>
                          openOrchestratorStudio(latestWorkflowRun ? "runtime" : "design", node.id)
                        }
                        title="点击放大至全屏指挥台查看该节点详情与三泳道轨迹"
                      >
                        <div className="mini-node-left">
                          <span><WorkflowIcon role={node.role} /></span>
                          <strong>{node.title}</strong>
                        </div>
                        <div className="mini-node-right">
                          <span
                            className="studio-mini-chip"
                            style={{ color: eng.color, background: eng.softBg, borderColor: "transparent" }}
                          >
                            {eng.shortLabel}
                          </span>
                          <span className={`studio-runtime-chip ${isWaitingApproval ? "waiting" : st}`}>{badge}</span>
                        </div>
                      </button>
                    );
                  };

                  const stdIds = [
                    "n-plan",
                    "n-gate",
                    "n-fe",
                    "n-be",
                    "n-merge",
                    "n-review",
                    "n-done"
                  ] as const;
                  const nodeById = new Map(miniDisplayGraph.nodes.map((n) => [n.id, n]));
                  const hasStandardCore = stdIds.every((id) => nodeById.has(id));
                  const stdSet = new Set<string>(stdIds);
                  const extraNodes = miniDisplayGraph.nodes.filter((n) => !stdSet.has(n.id));
                  const waitingGate = latestWorkflowRun?.status === "awaiting_approval";

                  const groups = implementationGroups(miniDisplayGraph, ["frontend", "backend"]);
                  const gateBox = waitingGate ? (
                    <div className="mini-gate-box">
                      <input
                        type="text"
                        className="form-input"
                        style={{ fontSize: "var(--ui-font-detail)", padding: "4px 8px" }}
                        value={miniGateFeedback}
                        onChange={(e) => setMiniGateFeedback(e.target.value)}
                        disabled={submittingMiniGate}
                        placeholder="如需修改方案可填意见…"
                      />
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          type="button"
                          className="btn btn-green studio-btn-sm"
                          style={{ flex: 1 }}
                          disabled={submittingMiniGate}
                          onClick={() => void handleMiniGateDecision("approve")}
                        >
                          ✓ 批准并开发
                        </button>
                        <button
                          type="button"
                          className="btn btn-subtle studio-btn-sm"
                          disabled={submittingMiniGate}
                          onClick={() => void handleMiniGateDecision("revise")}
                        >
                          ✎ 修订
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger studio-btn-sm"
                          disabled={submittingMiniGate}
                          aria-label="拒绝并终止"
                          title="拒绝并终止"
                          onClick={() => void handleMiniGateDecision("reject")}
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  ) : null;

                  // 非标准自定义拓扑：按实际节点顺序及 Worktree 并行归组动态渲染，避免空槽位与悬空箭头
                  if (!hasStandardCore) {
                    const orderedNodes = [...miniDisplayGraph.nodes].sort((a, b) => a.x - b.x || a.y - b.y);
                    const wtNodes = orderedNodes.filter(
                      (n) => Boolean(n.worktreeGroup) || n.permission === "worktree_write"
                    );
                    const wtRendered = { done: false };
                    const items: React.ReactNode[] = [];
                    orderedNodes.forEach((node) => {
                      const inWt = Boolean(node.worktreeGroup) || node.permission === "worktree_write";
                      if (inWt && wtNodes.length >= 2) {
                        if (wtRendered.done) return;
                        wtRendered.done = true;
                        if (items.length > 0) {
                          items.push(<div key={`arrow-wt-${node.id}`} className="mini-arrow">↓</div>);
                        }
                        items.push(
                          <div key="mini-wt-group" className="mini-parallel">
                            {wtNodes.map((wn) => renderMiniNode(wn.id))}
                          </div>
                        );
                        return;
                      }
                      if (items.length > 0) {
                        items.push(<div key={`arrow-${node.id}`} className="mini-arrow">↓</div>);
                      }
                      items.push(renderMiniNode(node.id));
                      if (node.type === "gate" && node.requireApproval && gateBox) {
                        items.push(<React.Fragment key={`gate-${node.id}`}>{gateBox}</React.Fragment>);
                      }
                    });
                    return items;
                  }

                  return (
                    <>
                      {renderMiniNode("n-plan")}
                      <div className="mini-arrow">↓</div>
                      {renderMiniNode("n-gate")}
                      {gateBox ?? <div className="mini-arrow">↓</div>}

                      {groups.map((group, index) => <React.Fragment key={group[0]}>
                        {index > 0 && <div className="mini-arrow">↓</div>}
                        <div className={group.length > 1 ? "mini-parallel" : undefined}>
                          {group.map(role => renderMiniNode(role === "frontend" ? "n-fe" : "n-be"))}
                        </div>
                      </React.Fragment>)}

                      <div className="mini-arrow">↓</div>
                      {renderMiniNode("n-merge")}
                      <div className="mini-arrow">↓</div>
                      {renderMiniNode("n-review")}

                      {latestWorkflowRun?.loopTriggered || latestWorkflowRun?.status === "fixing" ? (
                        <div className="mini-arrow loop">↺ 检出问题，回跳定向返工修复中</div>
                      ) : (
                        <div className="mini-arrow">↓</div>
                      )}

                      {renderMiniNode("n-done")}

                      {extraNodes.length > 0 && (
                        <div className="mini-extra-nodes">
                          <div style={{ fontSize: "var(--ui-font-caption)", color: "var(--text-muted)", marginBottom: 4 }}>
                            自定义扩展节点 ({extraNodes.length})
                          </div>
                          {extraNodes.map((n) => renderMiniNode(n.id))}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>

              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-accent"
                  style={{ flex: 1, justifyContent: "center" }}
                  onClick={() =>
                    openOrchestratorStudio(
                      latestWorkflowRun ? "runtime" : "design",
                      null,
                      latestWorkflowRun?.id ?? null
                    )
                  }
                >
                  ↗ 放大至全屏指挥台
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  onClick={() => openOrchestratorStudio("design")}
                >
                  🎨 编辑画布
                </button>
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* 高清截图放大预览弹窗 */}
      {previewZoomOpen && browserState?.screenshotDataUrl && (
        <div className="modal-backdrop" onClick={() => setPreviewZoomOpen(false)}>
          <div className="browser-zoom-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="browser-zoom-head">
              <div style={{ minWidth: 0 }}>
                <strong>{browserState.title || "工作浏览器截图预览"}</strong>
                {browserState.url && (
                  <div className="browser-meta-url" style={{ marginTop: 2 }}>
                    {browserState.url}
                  </div>
                )}
              </div>
              <button type="button" className="icon-btn" onClick={() => setPreviewZoomOpen(false)}>
                ✕ 关闭
              </button>
            </div>
            <div className="browser-zoom-body">
              <img
                src={browserState.screenshotDataUrl}
                alt={browserState.title || "工作浏览器高清截图"}
              />
            </div>
          </div>
        </div>
      )}

      {/* 试改送审：先预览目标分支、范围与排除项，确认后才冻结候选 */}
      {draftTask && (
        <TaskDraftDialog
          taskId={draftTask.taskId}
          taskRole={draftTask.taskRole}
          worktreeBranch={draftTask.worktreeBranch}
          previousDraft={draftTask.draft}
          onClose={() => setDraftTask(null)}
        />
      )}

      {/* 40901 外部修改冲突强制覆盖确认弹窗（原生模态，初始焦点在取消） */}
      {conflictAction && (
        <FileConflictDialog
          titleId="file-conflict-title"
          title={conflictAction.kind === "worktree_merge"
            ? "⚠ 检测到 Worktree 合并文件冲突 (40901)"
            : "⚠ 检测到文件外部修改冲突 (40901)"}
          busy={confirmingConflict}
          confirmDisabled={!conflictAction.preview?.files.length}
          cancelLabel={conflictAction.kind === "worktree_merge" ? "取消合并" : "取消回滚"}
          confirmLabel={conflictAction.kind === "worktree_merge" ? "确认强制覆盖合并" : "确认强制覆盖回滚"}
          onCancel={() => setConflictAction(null)}
          onConfirm={() => void handleConfirmForceRevert()}
        >
          <div className="conflict-dialog-copy">
            <p>{conflictAction.message}</p>
            {(conflictAction.kind === "single_snapshot" || conflictAction.kind === "single_checkpoint") && (
              <p style={{ marginTop: 6, fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-detail)" }}>
                目标文件：{conflictAction.filePath}
              </p>
            )}
            {conflictAction.kind === "worktree_merge" && (
              <p style={{ marginTop: 6, fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-detail)" }}>
                子任务：{conflictAction.taskRole}
                {conflictAction.worktreeBranch ? ` (${conflictAction.worktreeBranch})` : ""}
              </p>
            )}
          </div>
          {conflictAction.preview?.files.length
            ? <FileConflictCompare preview={conflictAction.preview} />
            : <div className="conflict-preview-unavailable" role="alert">
              没有取得可比较的新内容，本次先阻止强制覆盖。请关闭后重试；文件仍保持原样。
            </div>}
          <p className="conflict-destructive-note">
            {conflictAction.kind === "worktree_merge"
              ? "确认后将以 Worktree 待合入内容覆盖主工作区的冲突文件。"
              : "确认后将用上方待写入内容覆盖当前文件，手工编辑会丢失。"}
          </p>
        </FileConflictDialog>
      )}
    </>
  );
};
