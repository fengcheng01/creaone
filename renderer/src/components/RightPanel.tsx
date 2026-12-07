/**
 * 右侧按需上下文面板组件
 * Tab 1：代码快照列表、Unified Diff 着色对比、单文件/整轮一键撤销及 40901 冲突确认弹窗
 * Tab 2：纯 Node 办公数据表格（支持排序/搜索）+ 纯内联 SVG 统计图 + 导出 .xlsx
 * Tab 3：结构化需求评审清单（按高危/中危/边界/测试分组、勾选进度、手动追加）+ 导出 Word (.docx)
 * Tab 4：Electron 内置双会话 CDP 工作浏览器（work / ephemeral 隔离）与人工接管面板
 */

import React, { useEffect, useMemo, useState } from "react";
import type {
  BrowserMode,
  ReviewChecklistItem,
  ReviewItemLevel,
  RightTabType,
  TableCellValue,
  TablePreviewChart,
  TablePreviewPayload
} from "../types/contract";
import { mergeDiffTimeline, type UnifiedDiffFileItem } from "../utils/diffTimeline";
import { resolveHarnessDisplayMeta } from "../utils/harness";
import {
  resolveWorkflowCurrentPhaseLabel,
  resolveWorkflowStatusMeta
} from "../utils/orchestration";
import {
  createFallbackWorkflowGraphsState,
  projectWorkflowRunVisuals,
  resolveStudioEngineColor
} from "../utils/workflowGraph";
import { useWorkbench } from "../stores/workbench";

const RIGHT_TABS: Array<{ id: RightTabType; label: string }> = [
  { id: "diff", label: "代码与 Diff" },
  { id: "table", label: "表格与图表" },
  { id: "review", label: "评审清单" },
  { id: "browser", label: "工作浏览器" },
  { id: "orchestration", label: "⚡ 实时编排" }
];

const REVIEW_LEVELS: ReviewItemLevel[] = ["高危", "中危", "边界", "测试"];

const REVIEW_LEVEL_CLASS: Record<ReviewItemLevel, string> = {
  高危: "high",
  中危: "medium",
  边界: "edge",
  测试: "test"
};

/** 解析 Unified Diff 文本并返回带样式分类的行数组 */
function parseDiffLines(diffText: string): Array<{ kind: "hunk" | "add" | "del" | "ctx"; text: string }> {
  if (!diffText) return [];
  return diffText.split(/\r?\n/).map((line) => {
    if (line.startsWith("@@") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("Index:") || line.startsWith("===")) {
      return { kind: "hunk", text: line };
    }
    if (line.startsWith("+")) {
      return { kind: "add", text: line };
    }
    if (line.startsWith("-")) {
      return { kind: "del", text: line };
    }
    return { kind: "ctx", text: line };
  });
}

/** 格式化单元格展示文本 */
function formatCellText(val: TableCellValue | undefined): string {
  if (val === null || val === undefined) return "—";
  if (typeof val === "boolean") return val ? "是" : "否";
  if (typeof val === "number") {
    return Number.isInteger(val) ? val.toLocaleString() : Number(val.toFixed(2)).toLocaleString();
  }
  return String(val);
}

/** 尝试将单元格解析为有限数值 */
function toFiniteNumber(val: TableCellValue | undefined): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    const cleaned = val.replace(/[,，%\s]/g, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 紧凑格式化坐标轴数值刻度 */
function formatAxisTick(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** 自动推导或验证表格可用于渲染 SVG 的图表配置 */
function resolveChartSpec(table: TablePreviewPayload): TablePreviewChart | null {
  if (table.chart && table.chart.labelKey && table.chart.valueKey) {
    return table.chart;
  }
  if (table.columns.length < 2 || table.rows.length === 0) return null;
  const valueKey = table.columns.find((col) =>
    table.rows.some((r) => toFiniteNumber(r[col]) !== null)
  );
  if (!valueKey) return null;
  const labelKey = table.columns.find((col) => col !== valueKey) ?? table.columns[0];
  return { type: "bar", labelKey, valueKey };
}

/** 冲突二次确认待执行动作 */
type ConflictPendingAction =
  | { kind: "single_snapshot"; snapshotId: string; filePath: string; message: string }
  | { kind: "turn_snapshot"; turnId: string; message: string }
  | { kind: "single_checkpoint"; checkpointId: string; filePath: string; message: string }
  | { kind: "turn_checkpoint"; checkpointId: string; turnId: string; message: string }
  | { kind: "worktree_merge"; taskId: string; taskRole: string; worktreeBranch?: string; message: string };

/** 纯内联 SVG 统计图表组件（支持柱状图 bar 与折线图 line） */
const InlineSvgChart: React.FC<{
  table: TablePreviewPayload;
  chart: TablePreviewChart;
}> = ({ table, chart }) => {
  const points = useMemo(() => {
    const list: Array<{ label: string; value: number }> = [];
    for (const row of table.rows) {
      const num = toFiniteNumber(row[chart.valueKey]);
      if (num === null) continue;
      const rawLabel = row[chart.labelKey];
      const label = formatCellText(rawLabel);
      list.push({ label, value: num });
      if (list.length >= 12) break;
    }
    return list;
  }, [table.rows, chart.labelKey, chart.valueKey]);

  if (points.length === 0) return null;

  const width = 376;
  const height = 186;
  const padLeft = 42;
  const padRight = 12;
  const padTop = 16;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const values = points.map((p) => p.value);
  const maxVal = Math.max(0, ...values);
  const minVal = Math.min(0, ...values);
  const span = maxVal - minVal || 1;
  const ticks = [0, 0.33, 0.67, 1].map((ratio) => minVal + span * ratio);
  const toY = (val: number) => padTop + plotH - ((val - minVal) / span) * plotH;
  const zeroY = toY(0);

  return (
    <div className="svg-chart-card">
      <div className="svg-chart-head">
        <span>
          📊 {chart.valueKey}
          {chart.unit ? ` (${chart.unit})` : ""}
        </span>
        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)" }}>
          {chart.type === "line" ? "趋势折线" : "分布柱状"} · {points.length} 项
          {table.rows.length > 12 ? `（前 12 / ${table.rows.length}）` : ""}
        </span>
      </div>

      <svg
        className="svg-chart-canvas"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${table.title} 统计图`}
      >
        {/* 水平参考网格线与 Y 轴刻度 */}
        {ticks.map((tk, i) => {
          const y = toY(tk);
          return (
            <g key={i}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="var(--border-hairline)"
                strokeDasharray={i === 0 ? undefined : "3 3"}
              />
              <text
                x={padLeft - 6}
                y={y + 3}
                textAnchor="end"
                fontSize="9.5"
                fill="var(--text-muted)"
                style={{ fontFamily: "var(--font-mono)" }}
              >
                {formatAxisTick(tk)}
              </text>
            </g>
          );
        })}

        {chart.type === "line" ? (
          <>
            {points.length > 1 && (
              <polygon
                fill="var(--accent-soft)"
                points={[
                  `${padLeft + plotW / (points.length * 2)},${zeroY}`,
                  ...points.map((pt, idx) => {
                    const x = padLeft + ((idx + 0.5) / points.length) * plotW;
                    return `${x},${toY(pt.value)}`;
                  }),
                  `${padLeft + ((points.length - 0.5) / points.length) * plotW},${zeroY}`
                ].join(" ")}
              />
            )}
            <polyline
              fill="none"
              stroke="var(--accent)"
              strokeWidth="2.2"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={points
                .map((pt, idx) => {
                  const x = padLeft + ((idx + 0.5) / points.length) * plotW;
                  return `${x},${toY(pt.value)}`;
                })
                .join(" ")}
            />
            {points.map((pt, idx) => {
              const x = padLeft + ((idx + 0.5) / points.length) * plotW;
              const y = toY(pt.value);
              const shortLabel = pt.label.length > 6 ? `${pt.label.slice(0, 5)}…` : pt.label;
              return (
                <g key={idx}>
                  <circle cx={x} cy={y} r="3.6" fill="var(--accent)" stroke="var(--bg-panel)" strokeWidth="1.4">
                    <title>{`${pt.label}: ${pt.value}${chart.unit ? ` ${chart.unit}` : ""}`}</title>
                  </circle>
                  <text
                    x={x}
                    y={height - 12}
                    textAnchor="middle"
                    fontSize="9.5"
                    fill="var(--text-secondary)"
                  >
                    {shortLabel}
                  </text>
                </g>
              );
            })}
          </>
        ) : (
          points.map((pt, idx) => {
            const slotW = plotW / points.length;
            const barW = Math.max(8, Math.min(28, slotW * 0.58));
            const x = padLeft + idx * slotW + (slotW - barW) / 2;
            const valY = toY(pt.value);
            const barTop = Math.min(valY, zeroY);
            const barH = Math.max(2, Math.abs(zeroY - valY));
            const shortLabel = pt.label.length > 6 ? `${pt.label.slice(0, 5)}…` : pt.label;
            return (
              <g key={idx}>
                <rect
                  x={x}
                  y={barTop}
                  width={barW}
                  height={barH}
                  rx="3"
                  fill="var(--accent)"
                  opacity="0.88"
                >
                  <title>{`${pt.label}: ${pt.value}${chart.unit ? ` ${chart.unit}` : ""}`}</title>
                </rect>
                <text
                  x={x + barW / 2}
                  y={barTop - 4}
                  textAnchor="middle"
                  fontSize="9"
                  fill="var(--text-muted)"
                  style={{ fontFamily: "var(--font-mono)" }}
                >
                  {formatAxisTick(pt.value)}
                </text>
                <text
                  x={x + barW / 2}
                  y={height - 12}
                  textAnchor="middle"
                  fontSize="9.5"
                  fill="var(--text-secondary)"
                >
                  {shortLabel}
                </text>
              </g>
            );
          })
        )}
      </svg>
    </div>
  );
};

export const RightPanel: React.FC = () => {
  const {
    rightTab,
    setRightTab,
    activeSession,
    plugins,
    openSettings,
    snapshots,
    checkpoints,
    sessionTasks,
    turnHarnessMap,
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
    toggleReviewItem,
    addReviewItem,
    exportExcelArtifact,
    exportWordArtifact,
    browserState,
    browserBusy,
    refreshBrowserState,
    openBrowserUrl,
    observeBrowser,
    actBrowser,
    toggleBrowserVisibility,
    resolveBrowserHandoff,
    clearWorkBrowserStorage,
    sessionWorkflows,
    hasActiveWorkflow,
    workflowGraphsState,
    orchestrationPresets,
    orchestrationProfile,
    approveWorkflow,
    openOrchestratorStudio
  } = useWorkbench();

  const [miniGateFeedback, setMiniGateFeedback] = useState("");
  const [submittingMiniGate, setSubmittingMiniGate] = useState(false);

  const [selectedDiffKey, setSelectedDiffKey] = useState<string | null>(null);
  const [busyRevertId, setBusyRevertId] = useState<string | null>(null);
  const [conflictAction, setConflictAction] = useState<ConflictPendingAction | null>(null);
  const [deliveryLogExpanded, setDeliveryLogExpanded] = useState(false);

  // 表格与图表状态
  const [selectedTableIndex, setSelectedTableIndex] = useState(0);
  const [tableSearch, setTableSearch] = useState("");
  const [sortState, setSortState] = useState<{ column: string; dir: "asc" | "desc" } | null>(null);
  const [exportingExcel, setExportingExcel] = useState(false);
  const [lastExcelPath, setLastExcelPath] = useState<string | null>(null);

  // 评审清单状态
  const [selectedReviewIndex, setSelectedReviewIndex] = useState(0);
  const [newItemLevel, setNewItemLevel] = useState<ReviewItemLevel>("边界");
  const [newItemText, setNewItemText] = useState("");
  const [exportingWord, setExportingWord] = useState(false);
  const [lastWordPath, setLastWordPath] = useState<string | null>(null);

  // 工作浏览器交互状态
  const [selectedBrowserMode, setSelectedBrowserMode] = useState<BrowserMode>("work");
  const [browserUrlInput, setBrowserUrlInput] = useState("");
  const [editingBrowserUrl, setEditingBrowserUrl] = useState(false);
  const [elementsCollapsed, setElementsCollapsed] = useState(false);
  const [elementFilter, setElementFilter] = useState("");
  const [confirmClearWork, setConfirmClearWork] = useState(false);
  const [previewZoomOpen, setPreviewZoomOpen] = useState(false);

  const diffTimeline = useMemo(
    () => mergeDiffTimeline(snapshots, checkpoints, turnHarnessMap, sessionTasks),
    [snapshots, checkpoints, turnHarnessMap, sessionTasks]
  );

  /** 当变更文件列表更新时默认选中第一条 */
  useEffect(() => {
    if (diffTimeline.items.length === 0) {
      setSelectedDiffKey(null);
      return;
    }
    if (!selectedDiffKey || !diffTimeline.items.some((s) => s.key === selectedDiffKey)) {
      setSelectedDiffKey(diffTimeline.items[0].key);
    }
  }, [diffTimeline.items, selectedDiffKey]);

  /** 新增表格或评审清单时自动定位到最新一份 */
  useEffect(() => {
    if (tablePreviews.length > 0) {
      setSelectedTableIndex(tablePreviews.length - 1);
      setSortState(null);
      setTableSearch("");
      setLastExcelPath(null);
    } else {
      setSelectedTableIndex(0);
    }
  }, [tablePreviews.length]);

  useEffect(() => {
    if (reviewChecklists.length > 0) {
      setSelectedReviewIndex(reviewChecklists.length - 1);
      setLastWordPath(null);
    } else {
      setSelectedReviewIndex(0);
    }
  }, [reviewChecklists.length]);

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
    setPreviewZoomOpen(false);
    setDeliveryLogExpanded(false);
  }, [activeSession?.id]);

  /** 当截图被清空或替换时自动复位放大预览弹窗，避免下次观察自动重现 */
  useEffect(() => {
    setPreviewZoomOpen(false);
  }, [browserState?.screenshotDataUrl]);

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

  const activeDiffItem: UnifiedDiffFileItem | null = useMemo(
    () => diffTimeline.items.find((s) => s.key === selectedDiffKey) ?? diffTimeline.items[0] ?? null,
    [diffTimeline.items, selectedDiffKey]
  );

  const diffLines = useMemo(
    () => (activeDiffItem ? parseDiffLines(activeDiffItem.diffText) : []),
    [activeDiffItem]
  );

  const safeTableIdx = Math.min(selectedTableIndex, Math.max(0, tablePreviews.length - 1));
  const activeTable = tablePreviews[safeTableIdx] ?? null;

  /** 过滤并排序后的表格数据行 */
  const displayedRows = useMemo(() => {
    if (!activeTable) return [];
    const q = tableSearch.trim().toLowerCase();
    const filtered = q
      ? activeTable.rows.filter((row) =>
          activeTable.columns.some((col) => formatCellText(row[col]).toLowerCase().includes(q))
        )
      : activeTable.rows;

    if (!sortState) return filtered;
    const { column, dir } = sortState;
    const factor = dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const va = a[column];
      const vb = b[column];
      const na = toFiniteNumber(va);
      const nb = toFiniteNumber(vb);
      if (na !== null && nb !== null) {
        return (na - nb) * factor;
      }
      return formatCellText(va).localeCompare(formatCellText(vb), "zh-CN") * factor;
    });
  }, [activeTable, tableSearch, sortState]);

  const resolvedChart = useMemo(
    () => (activeTable ? resolveChartSpec(activeTable) : null),
    [activeTable]
  );

  const safeReviewIdx = Math.min(selectedReviewIndex, Math.max(0, reviewChecklists.length - 1));
  const activeReview = reviewChecklists[safeReviewIdx] ?? null;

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
            message: res.message || "文件已被外部修改，是否确认强制覆盖回滚？"
          });
        }
      } else if (item.snapshotId) {
        const res = await revertSingleSnapshot(item.snapshotId, force);
        if (res.conflict) {
          setConflictAction({
            kind: "single_snapshot",
            snapshotId: item.snapshotId,
            filePath: item.filePath,
            message: res.message || "文件已被外部修改，是否确认强制覆盖回滚？"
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
            message: res.message || "本轮存在已被外部修改的文件，是否确认整轮强制覆盖回滚？"
          });
        }
      } else {
        const res = await revertTurnSnapshots(grp.turnId, force);
        if (res.conflict) {
          setConflictAction({
            kind: "turn_snapshot",
            turnId: grp.turnId,
            message: res.message || "本轮存在已被外部修改的文件，是否确认整轮强制覆盖回滚？"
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
          message: res.message || "主工作区存在冲突文件，是否确认强制覆盖合并？"
        });
      }
    } finally {
      setBusyRevertId(null);
    }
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
    if (!conflictAction) return;
    const pending = conflictAction;
    setConflictAction(null);
    if (pending.kind === "single_snapshot") {
      setBusyRevertId(`snap:${pending.snapshotId}`);
      try {
        await revertSingleSnapshot(pending.snapshotId, true);
      } finally {
        setBusyRevertId(null);
      }
    } else if (pending.kind === "turn_snapshot") {
      setBusyRevertId(`snap:${pending.turnId}`);
      try {
        await revertTurnSnapshots(pending.turnId, true);
      } finally {
        setBusyRevertId(null);
      }
    } else if (pending.kind === "single_checkpoint") {
      setBusyRevertId(`cp:${pending.checkpointId}:${pending.filePath}`);
      try {
        await revertCheckpoint(pending.checkpointId, pending.filePath, true);
      } finally {
        setBusyRevertId(null);
      }
    } else if (pending.kind === "worktree_merge") {
      setBusyRevertId(`wt:${pending.taskId}`);
      try {
        await mergeAgentTask(pending.taskId, true);
      } finally {
        setBusyRevertId(null);
      }
    } else {
      setBusyRevertId(`cp:${pending.checkpointId}`);
      try {
        await revertCheckpoint(pending.checkpointId, undefined, true);
      } finally {
        setBusyRevertId(null);
      }
    }
  };

  /** 导出当前表格为 .xlsx */
  const handleExportExcel = async () => {
    if (!activeTable || exportingExcel) return;
    setExportingExcel(true);
    try {
      const res = await exportExcelArtifact({
        title: activeTable.title,
        columns: activeTable.columns,
        rows: displayedRows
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

  const handleAddCheck = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newItemText.trim();
    if (!trimmed) return;
    addReviewItem(safeReviewIdx, newItemLevel, trimmed);
    setNewItemText("");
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
  const latestWorkflowRun = sessionWorkflows[0] ?? null;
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
    () => projectWorkflowRunVisuals(latestWorkflowRun, miniDisplayGraph),
    [latestWorkflowRun, miniDisplayGraph]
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

  return (
    <>
      <aside className="right-panel">
        {/* 顶部 4 Tab 切换栏 */}
        <div className="right-tabs">
          {RIGHT_TABS.map((tab) => {
            let badge = "";
            if (tab.id === "diff" && diffTimeline.totalFiles > 0) {
              badge = ` (${diffTimeline.totalFiles})`;
            } else if (tab.id === "table" && tablePreviews.length > 0) {
              badge = ` (${tablePreviews.length})`;
            } else if (tab.id === "review" && reviewStats.total > 0) {
              badge = ` (${reviewStats.done}/${reviewStats.total})`;
            } else if (tab.id === "browser") {
              if (browserState?.handoffRequired) {
                badge = " · 待接管";
              } else if (browserState?.isOpen) {
                badge = " · 运行中";
              }
            } else if (tab.id === "orchestration" && latestWorkflowRun) {
              if (latestWorkflowRun.status === "awaiting_approval") {
                badge = " · 待审批";
              } else if (hasActiveWorkflow) {
                badge = ` · R${latestWorkflowRun.round}/${latestWorkflowRun.maxRounds}`;
              }
            }
            return (
              <button
                key={tab.id}
                type="button"
                className={`right-tab ${rightTab === tab.id ? "active" : ""} ${
                  tab.id === "browser" && browserState?.handoffRequired ? "handoff-alert" : ""
                } ${
                  tab.id === "orchestration" && hasActiveWorkflow ? "orch-live-tab" : ""
                }`}
                onClick={() => setRightTab(tab.id)}
              >
                {tab.label}
                {badge}
              </button>
            );
          })}
        </div>

        <div className="right-content">
          {/* Tab 1: 代码与 Diff（完整对接 /snapshots 与撤销接口） */}
          {rightTab === "diff" && (
            <>
              {deliveryCard.status !== "empty" && (
                <div className={`panel-card delivery-card delivery-tone-${deliveryCard.tone} anim-in`}>
                  <div className="delivery-card-head">
                    <div>
                      <div className="delivery-card-title-row">
                        <span className={`delivery-badge delivery-badge-${deliveryCard.tone}`}>
                          {deliveryCard.badgeText}
                        </span>
                        <strong>{deliveryCard.headline}</strong>
                      </div>
                      <div className="delivery-card-detail">{deliveryCard.detail}</div>
                    </div>
                  </div>

                  <div className="delivery-card-files">
                    <span className="delivery-meta-label">
                      本会话改文件（{deliveryCard.changedFiles.length}）：
                    </span>
                    {deliveryCard.changedFiles.length === 0 ? (
                      <span className="delivery-meta-muted">当前无有效未撤销文件</span>
                    ) : (
                      <div className="delivery-file-chips">
                        {deliveryCard.changedFiles.slice(0, 4).map((filePath) => (
                          <span key={filePath} className="delivery-file-chip" title={filePath}>
                            {filePath}
                          </span>
                        ))}
                        {deliveryCard.changedFiles.length > 4 && (
                          <span className="delivery-meta-muted">
                            +{deliveryCard.changedFiles.length - 4} 个文件
                          </span>
                        )}
                      </div>
                    )}
                  </div>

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
                        style={{ padding: "3px 8px", fontSize: 11 }}
                        onClick={() => setDeliveryLogExpanded((v) => !v)}
                      >
                        {deliveryLogExpanded ? "收起失败摘要 ▲" : "展开失败摘要 ▼"}
                      </button>
                      {deliveryLogExpanded && (
                        <pre className="delivery-log-pre">{deliveryCard.failureExcerpt}</pre>
                      )}
                    </div>
                  )}

                  <div className="delivery-card-footnote">{deliveryCard.externalEditNote}</div>
                </div>
              )}

              <div className="panel-card anim-in">
                <div className="panel-title">
                  <span>变更文件与回滚记录 ({diffTimeline.totalFiles})</span>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "3px 8px", fontSize: 11 }}
                    disabled={!activeSession}
                    onClick={() =>
                      void Promise.all([refreshSnapshots(), refreshCheckpoints(), refreshSessionTasks()])
                    }
                  >
                    刷新记录
                  </button>
                </div>

                {diffTimeline.groups.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.6 }}>
                    当前会话尚无代码变更记录。内置引擎执行写操作前会保存文件快照；编码工作区 Git 仓库每轮结束后会自动生成无污染 Git Checkpoint；多 Agent 并发写入将在独立 Worktree 中完成并汇总至此。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {diffTimeline.groups.map((grp) => {
                      const hMeta = resolveHarnessDisplayMeta(grp.harnessId, harnesses);
                      const isWorktree = grp.source === "worktree_task";
                      const isBusyGroup = busyRevertId === grp.key;
                      return (
                        <div
                          key={grp.key}
                          className={isWorktree ? "worktree-diff-group" : undefined}
                          style={{
                            border: "1px solid var(--border-hairline)",
                            borderRadius: "var(--radius-sm)",
                            padding: 6,
                            background: "var(--bg-shell)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 6,
                              padding: "2px 4px",
                              fontSize: 11,
                              flexWrap: "wrap"
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap", minWidth: 0 }}>
                              <span className={`harness-badge tone-${hMeta.badgeTone}`}>
                                {hMeta.shortLabel}
                              </span>
                              <span className={`diff-source-tag ${isWorktree ? "worktree" : ""}`}>
                                {isWorktree
                                  ? `Worktree · ${grp.taskRole || "子任务"}`
                                  : grp.source === "git_checkpoint"
                                    ? "Git Checkpoint"
                                    : "快照"}
                              </span>
                              {isWorktree && grp.worktreeBranch && (
                                <span className="worktree-branch-pill" title={grp.worktreeBranch}>
                                  {grp.worktreeBranch}
                                </span>
                              )}
                              <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
                                {grp.turnId.slice(0, 8)} · +{grp.totalAdd} / -{grp.totalDel}
                              </span>
                            </div>
                            {isWorktree ? (
                              grp.taskStatus === "completed" ? (
                                <div className="worktree-group-actions">
                                  <button
                                    type="button"
                                    className="btn btn-accent"
                                    style={{ padding: "2px 8px", fontSize: 11, flexShrink: 0 }}
                                    disabled={isBusyGroup}
                                    onClick={() => void handleMergeWorktreeGroup(grp)}
                                  >
                                    {isBusyGroup ? "处理中…" : "采纳合并到主工作区"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-subtle"
                                    style={{ padding: "2px 8px", fontSize: 11, flexShrink: 0 }}
                                    disabled={isBusyGroup}
                                    onClick={() => void handleDiscardWorktreeGroup(grp)}
                                  >
                                    丢弃改动
                                  </button>
                                </div>
                              ) : (
                                <span
                                  className={`worktree-status-pill ${
                                    grp.taskStatus === "merged" ? "merged" : "discarded"
                                  }`}
                                >
                                  {grp.taskStatus === "merged" ? "✓ 已合并" : "已丢弃"}
                                </span>
                              )
                            ) : grp.hasActive ? (
                              <button
                                type="button"
                                className="btn btn-danger"
                                style={{ padding: "2px 8px", fontSize: 11, flexShrink: 0 }}
                                disabled={isBusyGroup}
                                onClick={() =>
                                  void handleRevertTurnGroup({
                                    source: grp.source === "git_checkpoint" ? "git_checkpoint" : "file_snapshot",
                                    turnId: grp.turnId,
                                    checkpointId: grp.checkpointId,
                                    key: grp.key
                                  })
                                }
                              >
                                {isBusyGroup ? "撤销中…" : "↺ 整轮撤销"}
                              </button>
                            ) : (
                              <span className="source-tag" style={{ flexShrink: 0 }}>已整轮回滚</span>
                            )}
                          </div>

                          {grp.items.map((item) => {
                            const statusChar = item.reverted
                              ? "↺"
                              : item.isDeleted
                                ? "D"
                                : item.isNew
                                  ? "A"
                                  : "M";
                            const statusColor = item.reverted
                              ? "var(--text-muted)"
                              : item.isDeleted
                                ? "var(--red)"
                                : item.isNew
                                  ? "var(--green)"
                                  : "var(--accent)";
                            return (
                              <div
                                key={item.key}
                                className={`diff-file-row ${activeDiffItem?.key === item.key ? "active" : ""}`}
                                onClick={() => setSelectedDiffKey(item.key)}
                              >
                                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                                  <span style={{ color: statusColor, fontWeight: 700 }}>
                                    {statusChar}
                                  </span>
                                  <span
                                    style={{
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                      textDecoration: item.reverted ? "line-through" : "none",
                                      color: item.reverted ? "var(--text-muted)" : "var(--text-primary)"
                                    }}
                                    title={item.filePath}
                                  >
                                    {item.filePath}
                                  </span>
                                </div>

                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                                  <span style={{ fontSize: 11, color: "var(--green)" }}>+{item.additions}</span>
                                  <span style={{ fontSize: 11, color: "var(--red)" }}>-{item.deletions}</span>
                                  {item.source === "worktree_task" ? (
                                    <span className="source-tag">
                                      {item.taskStatus === "merged"
                                        ? "已合并"
                                        : item.taskStatus === "discarded"
                                          ? "已丢弃"
                                          : "待合并"}
                                    </span>
                                  ) : item.reverted ? (
                                    <span className="source-tag">已撤销</span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn btn-subtle"
                                      style={{ padding: "2px 7px", fontSize: 11 }}
                                      disabled={busyRevertId === item.key}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleRevertSingleItem(item);
                                      }}
                                    >
                                      {busyRevertId === item.key ? "…" : "撤销"}
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {activeDiffItem && (
                <div className="panel-card anim-in">
                  <div className="panel-title">
                    <span
                      style={{
                        fontFamily: "var(--font-mono)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap"
                      }}
                      title={activeDiffItem.filePath}
                    >
                      {activeDiffItem.filePath}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                      <span
                        className={`harness-badge tone-${
                          resolveHarnessDisplayMeta(activeDiffItem.harnessId, harnesses).badgeTone
                        }`}
                      >
                        {resolveHarnessDisplayMeta(activeDiffItem.harnessId, harnesses).shortLabel}
                      </span>
                      <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
                        {activeDiffItem.source === "worktree_task"
                          ? activeDiffItem.taskStatus === "merged"
                            ? "Worktree 已合并"
                            : activeDiffItem.taskStatus === "discarded"
                              ? "Worktree 已丢弃"
                              : "Worktree Diff"
                          : activeDiffItem.reverted
                            ? "已恢复回滚"
                            : "Unified Diff"}
                      </span>
                    </div>
                  </div>

                  <div className="diff-code">
                    {diffLines.length === 0 ? (
                      <div style={{ padding: 10, color: "var(--text-muted)" }}>无文本 Diff 差异内容</div>
                    ) : (
                      diffLines.map((line, idx) => {
                        const cls =
                          line.kind === "hunk"
                            ? "diff-line diff-hunk"
                            : line.kind === "add"
                              ? "diff-line diff-add"
                              : line.kind === "del"
                                ? "diff-line diff-del"
                                : "diff-line";
                        return (
                          <div key={idx} className={cls}>
                            <span>{line.text || " "}</span>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {/* Tab 2: 表格与图表（真实数据表 + 纯 SVG 图表 + 导出 .xlsx） */}
          {rightTab === "table" && (
            <div className="panel-card anim-in">
              <div className="panel-title">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {activeTable ? activeTable.title : "表格与图表预览"}
                </span>
                {activeTable && (
                  <button
                    type="button"
                    className="btn btn-accent"
                    style={{ padding: "3px 9px", fontSize: 11 }}
                    disabled={exportingExcel || !activeSession}
                    onClick={() => void handleExportExcel()}
                  >
                    {exportingExcel ? "导出中…" : "导出 .xlsx"}
                  </button>
                )}
              </div>

              {!activeTable ? (
                <div className="phase-placeholder">
                  <strong style={{ color: "var(--text-primary)" }}>尚未生成结构化表格</strong>
                  <p>
                    拖入或附加 <code>.xlsx</code> / <code>.csv</code> 文件并在对话中让 Agent 汇总分析，
                    Agent 调用 <code>emit_table_preview</code> 后，将在此实时渲染可搜索排序的数据表与 SVG 统计图表，
                    并支持一键导出格式化 <code>.xlsx</code>。
                  </p>
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {tablePreviews.length > 1 && (
                    <div className="preview-switcher">
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>切换表格：</span>
                      <select
                        className="form-select"
                        style={{ flex: 1, padding: "3px 8px", fontSize: 11.5 }}
                        value={safeTableIdx}
                        onChange={(e) => {
                          setSelectedTableIndex(Number(e.target.value));
                          setSortState(null);
                          setTableSearch("");
                        }}
                      >
                        {tablePreviews.map((tbl, idx) => (
                          <option key={idx} value={idx}>
                            #{idx + 1} {tbl.title} ({tbl.rows.length} 行)
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {lastExcelPath && (
                    <div className="export-path-banner" title={lastExcelPath}>
                      ✓ 已导出 Excel：<code>{lastExcelPath}</code>
                    </div>
                  )}

                  {resolvedChart && <InlineSvgChart table={activeTable} chart={resolvedChart} />}

                  <div className="table-toolbar">
                    <input
                      type="text"
                      className="form-input"
                      style={{ flex: 1, padding: "4px 8px", fontSize: 11.5 }}
                      value={tableSearch}
                      onChange={(e) => setTableSearch(e.target.value)}
                      placeholder="搜索表格单元格内容…"
                    />
                    <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
                      {displayedRows.length}/{activeTable.rows.length} 行
                    </span>
                  </div>

                  <div className="data-table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          {activeTable.columns.map((col) => {
                            const isSorted = sortState?.column === col;
                            return (
                              <th key={col}>
                                <button
                                  type="button"
                                  className="table-sort-btn"
                                  onClick={() => handleToggleSort(col)}
                                  title="点击切换升序 / 降序"
                                >
                                  <span>{col}</span>
                                  <span className="sort-ind">
                                    {isSorted ? (sortState.dir === "asc" ? "↑" : "↓") : "⇅"}
                                  </span>
                                </button>
                              </th>
                            );
                          })}
                        </tr>
                      </thead>
                      <tbody>
                        {displayedRows.length === 0 ? (
                          <tr>
                            <td colSpan={Math.max(1, activeTable.columns.length)} className="table-empty-cell">
                              当前搜索条件下无匹配数据行
                            </td>
                          </tr>
                        ) : (
                          displayedRows.map((row, rIdx) => (
                            <tr key={rIdx}>
                              {activeTable.columns.map((col) => {
                                const val = row[col];
                                const isNum = typeof val === "number";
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
            <div className="panel-card anim-in">
              <div className="panel-title">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {activeReview ? activeReview.title : "需求评审复核清单"}
                </span>
                <button
                  type="button"
                  className="btn btn-accent"
                  style={{ padding: "3px 9px", fontSize: 11 }}
                  disabled={!activeReview || exportingWord || !activeSession}
                  onClick={() => void handleExportWord()}
                >
                  {exportingWord ? "导出中…" : "导出 Word (.docx)"}
                </button>
              </div>

              {reviewChecklists.length > 1 && (
                <div className="preview-switcher" style={{ marginBottom: 10 }}>
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>切换清单：</span>
                  <select
                    className="form-select"
                    style={{ flex: 1, padding: "3px 8px", fontSize: 11.5 }}
                    value={safeReviewIdx}
                    onChange={(e) => setSelectedReviewIndex(Number(e.target.value))}
                  >
                    {reviewChecklists.map((rev, idx) => (
                      <option key={idx} value={idx}>
                        #{idx + 1} {rev.title} ({rev.items.length} 项)
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {lastWordPath && (
                <div className="export-path-banner" style={{ marginBottom: 10 }} title={lastWordPath}>
                  ✓ 已导出 Word：<code>{lastWordPath}</code>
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
                      <span style={{ fontFamily: "var(--font-mono)" }}>
                        {reviewStats.done} / {reviewStats.total} ({reviewStats.percent}%)
                      </span>
                    </div>
                    <div className="review-progress-track">
                      <div
                        className="review-progress-fill"
                        style={{ width: `${reviewStats.percent}%` }}
                      />
                    </div>
                  </div>
                </>
              ) : (
                <div className="phase-placeholder" style={{ marginBottom: 10 }}>
                  <strong style={{ color: "var(--text-primary)" }}>尚未生成结构化评审清单</strong>
                  <p>
                    在「需求评审」场景中附加 <code>.docx</code> / <code>.pdf</code> 需求文档或指令要求评审后，
                    Agent 将推送按高危/中危/边界/测试分组的评审清单；您也可以直接在下方手动追加条目并导出 Word。
                  </p>
                </div>
              )}

              {/* 手动追加复核条目 */}
              <form onSubmit={handleAddCheck} className="review-add-form">
                <select
                  className="form-select"
                  style={{ width: 78, padding: "5px 6px", fontSize: 11.5 }}
                  value={newItemLevel}
                  onChange={(e) => setNewItemLevel(e.target.value as ReviewItemLevel)}
                >
                  {REVIEW_LEVELS.map((lv) => (
                    <option key={lv} value={lv}>
                      {lv}
                    </option>
                  ))}
                </select>
                <input
                  className="form-input"
                  style={{ flex: 1, padding: "5px 8px", fontSize: 12 }}
                  value={newItemText}
                  onChange={(e) => setNewItemText(e.target.value)}
                  placeholder="补充人工复核条目或边界条件..."
                />
                <button type="submit" className="btn btn-subtle" style={{ padding: "5px 10px" }}>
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
                          <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-muted)" }}>
                            {grpDone}/{grp.items.length}
                          </span>
                        </div>
                        <div className="review-group-items">
                          {grp.items.map((item) => (
                            <label key={item.id} className="review-item-row">
                              <input
                                type="checkbox"
                                checked={item.done}
                                onChange={() => toggleReviewItem(safeReviewIdx, item.id)}
                                style={{ marginTop: 3, accentColor: "var(--accent)" }}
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
                    style={{ padding: "2px 8px", fontSize: 11, flexShrink: 0 }}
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
                      style={{ padding: "2px 7px", fontSize: 11 }}
                      disabled={!activeSession || browserBusy}
                      onClick={() => void refreshBrowserState()}
                      title="同步最新浏览器状态"
                    >
                      同步
                    </button>
                  </div>
                </div>

                {/* 双会话模式切换分段开关 */}
                <div className="browser-mode-switch" role="tablist" aria-label="浏览器会话隔离模式">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedBrowserMode === "work"}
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
                    aria-selected={selectedBrowserMode === "ephemeral"}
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
                    style={{ flex: 1, fontFamily: "var(--font-mono)", fontSize: 12 }}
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
                        style={{ padding: "2px 8px", fontSize: 11 }}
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
                        style={{ padding: "2px 7px", fontSize: 11 }}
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
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-muted)" }}>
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
                  <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-muted)" }}>
                    {elementsCollapsed ? "▸ 展开" : "▾ 收起"}
                  </span>
                </button>

                {!elementsCollapsed && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {(browserState?.elements.length ?? 0) > 0 && (
                      <input
                        type="text"
                        className="form-input"
                        style={{ padding: "4px 8px", fontSize: 11.5 }}
                        value={elementFilter}
                        onChange={(e) => setElementFilter(e.target.value)}
                        placeholder="按 targetId / role / 名称过滤语义元素…"
                      />
                    )}

                    {filteredBrowserElements.length === 0 ? (
                      <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "4px 2px" }}>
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
          {rightTab === "orchestration" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="panel-card">
                <div className="panel-title">
                  <span>⚡ 实时编排拓扑</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {latestWorkflowRun && (
                      <span
                        className={`workflow-status-pill tone-${resolveWorkflowStatusMeta(latestWorkflowRun.status).tone}`}
                      >
                        {resolveWorkflowStatusMeta(latestWorkflowRun.status).label}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-accent"
                      style={{ padding: "3px 8px", fontSize: 11.5 }}
                      onClick={() =>
                        openOrchestratorStudio(latestWorkflowRun ? "runtime" : "design")
                      }
                    >
                      ↗ 放大至全屏指挥台
                    </button>
                  </div>
                </div>

                {latestWorkflowRun ? (
                  <div style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                    <div>
                      <strong style={{ color: "var(--text-primary)" }}>
                        {resolveWorkflowCurrentPhaseLabel(
                          latestWorkflowRun.currentPhase,
                          latestWorkflowRun.status
                        )}
                      </strong>
                      {latestWorkflowRun.maxRounds > 0 && (
                        <span style={{ marginLeft: 6, fontFamily: "var(--font-mono)" }}>
                          (Round {latestWorkflowRun.round}/{latestWorkflowRun.maxRounds})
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
                  <div style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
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
                    const eng = resolveStudioEngineColor(node.harnessId, harnesses);
                    const badge =
                      st === "running"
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
                        className={`mini-node ${st}`}
                        onClick={() =>
                          openOrchestratorStudio(latestWorkflowRun ? "runtime" : "design", node.id)
                        }
                        title="点击放大至全屏指挥台查看该节点详情与三泳道轨迹"
                      >
                        <div className="mini-node-left">
                          <span>{node.icon}</span>
                          <strong>{node.title}</strong>
                        </div>
                        <div className="mini-node-right">
                          <span
                            className="studio-mini-chip"
                            style={{ color: eng.color, background: eng.softBg, borderColor: "transparent" }}
                          >
                            {eng.shortLabel}
                          </span>
                          <span className={`studio-runtime-chip ${st}`}>{badge}</span>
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

                  const gateBox = waitingGate ? (
                    <div className="mini-gate-box">
                      <input
                        type="text"
                        className="form-input"
                        style={{ fontSize: 11.5, padding: "4px 8px" }}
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

                      <div className="mini-parallel">
                        {renderMiniNode("n-fe")}
                        {renderMiniNode("n-be")}
                      </div>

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
                          <div style={{ fontSize: 10.5, color: "var(--text-muted)", marginBottom: 4 }}>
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

      {/* 40901 外部修改冲突强制覆盖确认弹窗 */}
      {conflictAction && (
        <div className="modal-backdrop" onClick={() => setConflictAction(null)}>
          <div className="dialog-card" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ color: "var(--amber)" }}>
                {conflictAction.kind === "worktree_merge"
                  ? "⚠ 检测到 Worktree 合并文件冲突 (40901)"
                  : "⚠ 检测到文件外部修改冲突 (40901)"}
              </strong>
              <button type="button" className="icon-btn" onClick={() => setConflictAction(null)}>
                ✕
              </button>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.6 }}>
              <p>{conflictAction.message}</p>
              {(conflictAction.kind === "single_snapshot" || conflictAction.kind === "single_checkpoint") && (
                <p style={{ marginTop: 6, fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
                  目标文件：{conflictAction.filePath}
                </p>
              )}
              {conflictAction.kind === "worktree_merge" && (
                <p style={{ marginTop: 6, fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
                  子任务：{conflictAction.taskRole}
                  {conflictAction.worktreeBranch ? ` (${conflictAction.worktreeBranch})` : ""}
                </p>
              )}
              <p style={{ marginTop: 6 }}>
                {conflictAction.kind === "worktree_merge"
                  ? "主工作区文件在子任务创建后发生了变化，强制覆盖合并将直接以该 Worktree 的改动覆盖主工作区冲突文件。"
                  : "当前磁盘内容与记录的基线版本不一致，强制覆盖将丢失您在此之后对文件做出的手动编辑。"}
              </p>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn btn-subtle" onClick={() => setConflictAction(null)}>
                {conflictAction.kind === "worktree_merge" ? "取消合并" : "取消回滚"}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleConfirmForceRevert()}
              >
                {conflictAction.kind === "worktree_merge" ? "确认强制覆盖合并" : "确认强制覆盖回滚"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
