/**
 * 左侧工作空间与历史会话导航栏组件
 * 支持工作空间切换/创建/删除、FTS5 全文检索、按空间分组折叠 + 组内新建 + 一键切换按时间、底部设置入口
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { resolveSceneMeta, type PendingApprovalTarget, type Session, type Workspace, type WorkspaceKind } from "../types/contract";
import {
  ArrowDownWideNarrow, ChevronDown, ChevronRight, Folder, FolderPlus, Folders, GripVertical, Pencil, Pin, PinOff, Plus,
  History, Search, Settings2, ShieldAlert, Trash2, UserRound, X
} from "lucide-react";

import { AssistantSidebarSection } from "./AssistantSidebarSection";
import { TaskButton, SessionStatus, useTaskActivityState } from "./TaskCenter";
import { ConfirmDialog } from "./ConfirmDialog";
import { UpdateInstallConfirmDialog } from "./UpdateInstallConfirmDialog";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import {
  formatUpdateProgress,
  formatUpdateStageText,
  formatVersionTag,
  shouldShowUpdateBanner,
  updateTaskView
} from "../utils/browserUpdate";
import { ExternalSessionImportDialog } from "./ExternalSessionImportDialog";
import { partitionPinnedSessions, previewSessionGroup, SESSION_GROUP_PREVIEW_LIMIT } from "../utils/sessionGroups";
import {
  ATTENTION_PREVIEW_LIMIT,
  attentionTargetsForItem,
  attentionTargetSummary,
  excludeSessionIds,
} from "../utils/attentionQueue";
import {
  hasWorkspaceDragMoved,
  moveWorkspaceByOffset,
  reorderWorkspaceIds,
  WORKSPACE_REORDER_ANIMATION_MS,
  workspaceDropTarget
} from "../utils/workspaceReorder";
import { shortcutDisplayText } from "../utils/appShortcuts";

interface WorkspacePointerDrag {
  pointerId: number;
  sourceId: string;
  startX: number;
  startY: number;
  lastY: number;
  active: boolean;
  scrollTimer: number | null;
  head: HTMLElement;
  controller: AbortController;
  sourceHeight: number;
  previewIds: string[] | null;
  overlayDeltaX: number;
  overlayDeltaY: number;
}

interface WorkspaceDragView {
  sourceId: string;
  sourceHeight: number;
  overlay: {
    name: string;
    kind: WorkspaceKind;
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

/** 格式化相对时间展示 */
function formatRelativeTime(isoString: string, compact = false): string {
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}${compact ? "分" : " 分钟前"}`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}${compact ? "时" : " 小时前"}`;
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return `${days}${compact ? "天" : " 天前"}`;
  return new Date(ts).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

interface SessionRowProps {
  session: Session;
  isActive: boolean;
  sceneShortLabel: string;
  showWorkspaceName?: boolean;
  inPinnedSection?: boolean;
  onSelect: (sessionId: string) => void;
  onRename: (sessionId: string, title: string) => Promise<Session | null>;
  onTogglePin: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
}

/** 复用会话列表行组件：支持悬停置顶、重命名按钮与双击标题内联编辑 */
const SessionRow: React.FC<SessionRowProps> = React.memo(function SessionRow({
  session,
  isActive,
  sceneShortLabel,
  showWorkspaceName = false,
  inPinnedSection = false,
  onSelect,
  onRename,
  onTogglePin,
  onDelete
}: SessionRowProps) {
  const rowRef = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState(session.title);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // 防止 Enter/Esc 处理后紧接触发 onBlur 二次提交
  const finishGuardRef = useRef(false);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  useEffect(() => {
    if (isActive) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [isActive]);

  const startEditing = () => {
    finishGuardRef.current = false;
    setDraftTitle(session.title);
    setEditing(true);
  };

  const cancelEditing = () => {
    finishGuardRef.current = true;
    setEditing(false);
    setDraftTitle(session.title);
  };

  const commitEditing = async () => {
    if (finishGuardRef.current || saving) return;
    const trimmed = draftTitle.trim();
    if (!trimmed || trimmed === session.title) {
      finishGuardRef.current = true;
      setEditing(false);
      setDraftTitle(session.title);
      return;
    }
    finishGuardRef.current = true;
    setSaving(true);
    try {
      await onRename(session.id, trimmed);
    } finally {
      setSaving(false);
      setEditing(false);
    }
  };

  if (editing) {
    return (
      <div className="session-item-wrap editing">
        <div className={`session-item editing ${isActive ? "active" : ""}`}>
          <input
            ref={inputRef}
            type="text"
            className="session-title-input"
            value={draftTitle}
            maxLength={80}
            disabled={saving}
            aria-label="编辑会话标题"
            placeholder="输入会话标题（Enter 保存，Esc 取消）"
            onChange={(e) => setDraftTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void commitEditing();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                cancelEditing();
              }
            }}
            onBlur={() => {
              void commitEditing();
            }}
          />
          <div className="session-meta">
            <span className="scene-chip">{sceneShortLabel}</span>
            <span style={{ fontSize: "var(--ui-font-caption)", color: "var(--text-muted)" }}>
              Enter 保存 · Esc 取消
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="session-item-wrap">
      <button
        type="button"
        className={`session-item ${isActive ? "active" : ""}`}
        ref={rowRef}
        aria-current={isActive ? "page" : undefined}
        title={inPinnedSection
          ? `${session.title} · ${session.workspaceName} · ${sceneShortLabel} · ${formatRelativeTime(session.updatedAt)}`
          : `${session.title} · ${sceneShortLabel} · ${formatRelativeTime(session.updatedAt)}`}
        onClick={() => onSelect(session.id)}
      >
        <div
          className="session-title"
          title={`${session.title}（双击可重命名）`}
          onDoubleClick={(e) => {
            e.stopPropagation();
            startEditing();
          }}
        >
          {session.title}
        </div>
        <SessionStatus id={session.id} time={formatRelativeTime(session.updatedAt, true)} />
        {showWorkspaceName && <span className="session-meta">{session.workspaceName} · {sceneShortLabel}</span>}
      </button>
      <div className="session-item-actions">
        <button
          type="button"
          className={`tiny-pin-btn ${session.pinned ? "is-pinned" : ""}`}
          title={session.pinned ? "取消置顶" : "置顶会话"}
          aria-label={session.pinned ? "取消置顶会话" : "置顶会话"}
          aria-pressed={Boolean(session.pinned)}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin(session.id);
          }}
        >
          {session.pinned ? <PinOff size={13} /> : <Pin size={13} />}
        </button>
        <button
          type="button"
          className="tiny-edit-btn"
          title="重命名会话"
          aria-label="重命名会话"
          onClick={(e) => {
            e.stopPropagation();
            startEditing();
          }}
        >
          <Pencil size={13} />
        </button>
        <button
          type="button"
          className="tiny-del-btn"
          title="删除会话"
          aria-label="删除会话"
          onClick={(e) => {
            e.stopPropagation();
            onDelete(session.id);
          }}
        >
          <Trash2 size={13} />
        </button>
      </div>
    </div>
  );
});

export const Sidebar: React.FC = () => {
  const {
    workspaces,
    osStyle,
    appShortcuts,
    runtimeStatus,
    activeWorkspace,
    sessions: workspaceSessions,
    activeSession,
    scenes,
    sessionGroupMode,
    collapsedSpaces,
    searchQuery,
    setSearchQuery,
    setSessionGroupMode,
    toggleSpaceCollapsed,
    selectWorkspace,
    createWorkspace,
    deleteWorkspace,
    reorderWorkspaces,
    selectSession,
    createSession,
    renameSession,
    togglePinSession,
    deleteSession,
    openSettings,
    pushToast,
    updateCheckResult,
    updateBannerDismissed,
    dismissUpdateBanner,
    appUpdateDownload,
    updateRollback,
    updateRollbackBannerDismissed,
    dismissUpdateRollback,
    installAppUpdate,
    openUpdatePackage,
    platformInfo
  } = useWorkbench();

  const activeUpdate = appUpdateDownload;
  const [pendingUpdateAction, setPendingUpdateAction] = useState<"install" | "open" | null>(null);
  const updateTask = updateTaskView(activeUpdate, updateCheckResult);
  const updateFlowPhase =
    activeUpdate && activeUpdate.phase !== "idle" && activeUpdate.phase !== "ready"
      ? activeUpdate.phase
      : null;
  const updateProgress = formatUpdateProgress(activeUpdate?.received ?? 0, activeUpdate?.total ?? null);
  const updateFlowText = updateFlowPhase
    ? formatUpdateStageText(
        updateFlowPhase,
        activeUpdate?.received ?? 0,
        activeUpdate?.total ?? null,
        activeUpdate?.bytesPerSecond ?? null
      )
    : "";
  const updateFlowPercent =
    updateFlowPhase === "downloading" || updateFlowPhase === "staging"
      ? updateProgress.percent
      : null;
  const rollbackBanner = updateRollback && !updateRollbackBannerDismissed ? updateRollback : null;
  const showUpdateBanner = Boolean(rollbackBanner)
    || updateTask.busy || Boolean(updateTask.notice && !updateBannerDismissed)
    || shouldShowUpdateBanner(updateCheckResult, updateBannerDismissed);

  // 新建工作空间弹窗状态
  const spaceDialog = useRef<HTMLDialogElement>(null);
  const [spaceModalOpen, setSpaceModalOpen] = useState(false);
  const [spaceKind, setSpaceKind] = useState<WorkspaceKind>("coding");
  const [spaceName, setSpaceName] = useState("");
  const [spaceRootPath, setSpaceRootPath] = useState("");
  useEffect(() => {
    if (!spaceModalOpen) return;
    const dialog = spaceDialog.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, [spaceModalOpen]);
  const [submittingSpace, setSubmittingSpace] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [attentionCollapsed, setAttentionCollapsed] = useState(false);
  const [expandedAttentionSessionId, setExpandedAttentionSessionId] = useState<string | null>(null);
  const { pendingItems, stale: activityStale, jumpPending, openFilter } = useTaskActivityState();
  const sidebarScrollSavedRef = useRef<number | null>(null);
  const filterRowRef = useRef<HTMLDivElement>(null);
  const [expandedSessionGroups, setExpandedSessionGroups] = useState<Record<string, boolean>>({});
  const [workspaceDragView, setWorkspaceDragView] = useState<WorkspaceDragView | null>(null);
  const [workspacePreviewOrder, setWorkspacePreviewOrder] = useState<string[] | null>(null);
  const [workspaceSettleId, setWorkspaceSettleId] = useState<string | null>(null);
  const [workspaceOrderAnnouncement, setWorkspaceOrderAnnouncement] = useState("");
  const workspaceDragRef = useRef<WorkspacePointerDrag | null>(null);
  const suppressWorkspaceClickRef = useRef(false);
  const workspaceGroupRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const workspaceDragOverlayRef = useRef<HTMLDivElement>(null);
  const workspaceFlipFromRef = useRef<Map<string, number> | null>(null);
  const workspaceAnimationsRef = useRef<Map<string, Animation>>(new Map());
  const workspaceSettleTimerRef = useRef<number | null>(null);
  const sidebarScrollRef = useRef<HTMLDivElement>(null);
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: "session"; id: string; title: string }
    | { kind: "workspace"; id: string; name: string }
    | null
  >(null);

  /** 打开系统目录选择器并自动推导项目名称 */
  const handlePickDirectory = async () => {
    if (!window.creaoneHost?.pickDirectory) {
      pushToast("当前处于浏览器预览模式，请直接输入本机项目绝对路径", "info");
      return;
    }
    try {
      const picked = await window.creaoneHost.pickDirectory();
      if (picked) {
        setSpaceRootPath(picked);
        if (!spaceName.trim()) {
          const segments = picked.replace(/[\\/]+$/, "").split(/[\\/]/);
          const tail = segments[segments.length - 1];
          if (tail) setSpaceName(tail);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "选择目录失败";
      pushToast(msg, "error");
    }
  };

  /** 提交新建工作空间 */
  const handleCreateSpaceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = spaceName.trim();
    const trimmedPath = spaceRootPath.trim();
    if (!trimmedName) {
      pushToast("请输入工作空间名称", "error");
      return;
    }
    if (spaceKind === "coding" && !trimmedPath) {
      pushToast("项目空间必须指定本机根目录路径", "error");
      return;
    }

    setSubmittingSpace(true);
    try {
      const created = await createWorkspace({
        name: trimmedName,
        kind: spaceKind,
        rootPath: spaceKind === "coding" ? trimmedPath : undefined
      });
      if (created) {
        setSpaceModalOpen(false);
        setSpaceName("");
        setSpaceRootPath("");
      }
    } finally {
      setSubmittingSpace(false);
    }
  };

  // 全文检索只过滤侧栏。会话上下文、草稿键与设置始终使用完整列表。
  const query = searchQuery.trim();
  const [sessionFilter, setSessionFilter] = useState<"all" | "recent" | "pinned">("all");
  const filter = query ? "all" : sessionFilter;
  const filterIndicator = useSlidingIndicator(
    filterRowRef,
    'button[aria-pressed="true"]',
    [filter, query],
  );
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [matches, setMatches] = useState<{ query: string; ids: Set<string>; failed?: boolean } | null>(null);
  const allSessions = useMemo(() => workspaceSessions.filter(session => !session.assistantTopicKind), [workspaceSessions]);
  const sessionCount = allSessions.length;
  useEffect(() => {
    if (!query || runtimeStatus !== "online") {
      setMatches(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      try {
        const list = await apiClient.listSessions({ q: query }, signal);
        if (!signal.aborted) setMatches({ query, ids: new Set(list.map((s) => s.id)) });
      } catch (err) {
        if (signal.aborted) return;
        setMatches({ query, ids: new Set(), failed: true });
        pushToast(err instanceof Error ? err.message : "搜索会话失败", "error");
      }
    }, 150);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query, runtimeStatus, sessionCount, pushToast, searchAttempt]);

  const sessions = useMemo(() => query
    ? allSessions.filter((s) => matches?.query === query && matches.ids.has(s.id))
    : allSessions, [allSessions, query, matches]);
  const recentSessions = useMemo(() => filter === "recent"
    ? [...sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : [], [filter, sessions]);
  const { pinned: pinnedSessions, unpinned: unpinnedSessions } = useMemo(
    () => partitionPinnedSessions(sessions),
    [sessions]
  );
  // 活动快照未同步时，待确认列表可能是不完整或过期快照：绝不据此去重隐藏原会话行或置顶区。
  const attentionItems = useMemo(
    () => (filter !== "all" || query || activityStale ? [] : pendingItems.slice(0, ATTENTION_PREVIEW_LIMIT)),
    [pendingItems, query, activityStale, filter]
  );
  const attentionIds = useMemo(
    () => new Set(!attentionCollapsed ? attentionItems.map(item => item.session.id) : []),
    [attentionItems, attentionCollapsed]
  );
  const visiblePinnedSessions = useMemo(
    () => excludeSessionIds(pinnedSessions, attentionIds),
    [pinnedSessions, attentionIds]
  );
  const visibleUnpinnedSessions = useMemo(
    () => excludeSessionIds(unpinnedSessions, attentionIds),
    [unpinnedSessions, attentionIds]
  );
  const groups = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const s of visibleUnpinnedSessions) {
      const group = map.get(s.workspaceId) ?? [];
      group.push(s);
      map.set(s.workspaceId, group);
    }
    return map;
  }, [visibleUnpinnedSessions]);
  const bySpace = sessionGroupMode === "space";
  const canReorderWorkspaces = bySpace && !query && workspaces.length > 1 && runtimeStatus === "online";
  const orderedWorkspaces = useMemo(() => {
    if (!workspacePreviewOrder) return workspaces;
    const byId = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
    const ordered = workspacePreviewOrder.flatMap((id) => {
      const workspace = byId.get(id);
      return workspace ? [workspace] : [];
    });
    const included = new Set(ordered.map((workspace) => workspace.id));
    return [...ordered, ...workspaces.filter((workspace) => !included.has(workspace.id))];
  }, [workspacePreviewOrder, workspaces]);
  const workspaceInteractionRef = useRef({
    workspaces,
    reorderWorkspaces,
    canReorder: canReorderWorkspaces
  });
  workspaceInteractionRef.current = {
    workspaces,
    reorderWorkspaces,
    canReorder: canReorderWorkspaces
  };

  const captureWorkspaceVisualTops = (sourceId: string) => {
    const scroller = sidebarScrollRef.current;
    const scrollTop = scroller?.scrollTop ?? 0;
    const scrollerTop = scroller?.getBoundingClientRect().top ?? 0;
    const positions = new Map<string, number>();
    for (const [id, element] of workspaceGroupRefs.current) {
      if (id === sourceId) continue;
      positions.set(id, element.getBoundingClientRect().top - scrollerTop + scrollTop);
    }
    return positions;
  };

  const applyWorkspaceOverlayPosition = (drag: WorkspacePointerDrag) => {
    const overlay = workspaceDragOverlayRef.current;
    if (!overlay) return;
    overlay.style.setProperty("--workspace-drag-x", `${drag.overlayDeltaX}px`);
    overlay.style.setProperty("--workspace-drag-y", `${drag.overlayDeltaY}px`);
  };

  React.useLayoutEffect(() => {
    for (const animation of workspaceAnimationsRef.current.values()) animation.cancel();
    workspaceAnimationsRef.current.clear();

    const scroller = sidebarScrollRef.current;
    const scrollTop = scroller?.scrollTop ?? 0;
    const scrollerTop = scroller?.getBoundingClientRect().top ?? 0;
    const previousTops = workspaceFlipFromRef.current;
    workspaceFlipFromRef.current = null;
    if (!previousTops || document.documentElement.dataset.reducedMotion === "on") return;

    for (const [id, previousTop] of previousTops) {
      const element = workspaceGroupRefs.current.get(id);
      if (!element) continue;
      const currentTop = element.getBoundingClientRect().top - scrollerTop + scrollTop;
      const delta = previousTop - currentTop;
      if (Math.abs(delta) < 1) continue;
      const animation = element.animate(
        [
          { transform: `translate3d(0, ${delta}px, 0)` },
          { transform: "translate3d(0, 0, 0)" }
        ],
        {
          duration: WORKSPACE_REORDER_ANIMATION_MS,
          easing: "cubic-bezier(0.2, 0.8, 0.2, 1)"
        }
      );
      workspaceAnimationsRef.current.set(id, animation);
      animation.addEventListener("finish", () => {
        if (workspaceAnimationsRef.current.get(id) === animation) {
          workspaceAnimationsRef.current.delete(id);
        }
      }, { once: true });
    }
  }, [orderedWorkspaces, workspaceDragView?.sourceId]);

  const updateWorkspaceDropTarget = (
    drag: WorkspacePointerDrag,
    clientY: number,
    updatePreview = true
  ) => {
    const interaction = workspaceInteractionRef.current;
    const ids = interaction.workspaces.map((workspace) => workspace.id);
    if (!interaction.canReorder) {
      if (updatePreview && drag.previewIds) {
        workspaceFlipFromRef.current = captureWorkspaceVisualTops(drag.sourceId);
        drag.previewIds = null;
        setWorkspacePreviewOrder(null);
      }
      return;
    }

    const scroller = sidebarScrollRef.current;
    const scrollTop = scroller?.scrollTop ?? 0;
    const scrollerTop = scroller?.getBoundingClientRect().top ?? 0;
    const pointerY = scroller
      ? clientY - scrollerTop + scrollTop
      : clientY;
    const rects = ids.flatMap((id) => {
      const element = workspaceGroupRefs.current.get(id);
      if (!element) return [];
      // offsetTop 不受正在运行的 FLIP transform 影响，避免动画反向干扰落点判断。
      return [{ id, top: element.offsetTop, height: element.offsetHeight }];
    });
    const candidate = workspaceDropTarget(rects, pointerY, drag.sourceId);
    const nextIds = candidate
      ? reorderWorkspaceIds(ids, drag.sourceId, candidate.targetId, candidate.edge)
      : ids;
    const unchanged = nextIds.every((id, index) => id === ids[index]);
    const previewIds = unchanged ? null : nextIds;
    const previousPreview = drag.previewIds;
    const previewUnchanged = previousPreview === previewIds || (
      previousPreview !== null
      && previewIds !== null
      && previousPreview.length === previewIds.length
      && previousPreview.every((id, index) => id === previewIds[index])
    );
    drag.previewIds = previewIds;
    if (!updatePreview || previewUnchanged) return;
    workspaceFlipFromRef.current = captureWorkspaceVisualTops(drag.sourceId);
    setWorkspacePreviewOrder(previewIds);
  };

  const finishWorkspacePointer = (
    drag: WorkspacePointerDrag,
    commit: boolean,
    clientY?: number
  ) => {
    if (workspaceDragRef.current !== drag) return;
    if (drag.scrollTimer !== null) window.clearInterval(drag.scrollTimer);
    const visualTops = drag.active ? captureWorkspaceVisualTops(drag.sourceId) : null;
    if (drag.active && clientY !== undefined) updateWorkspaceDropTarget(drag, clientY, false);
    const moved = drag.active;
    const sourceId = drag.sourceId;
    const nextIds = drag.previewIds;
    drag.controller.abort();
    if (drag.head.hasPointerCapture(drag.pointerId)) {
      drag.head.releasePointerCapture(drag.pointerId);
    }
    if (visualTops) workspaceFlipFromRef.current = visualTops;
    workspaceDragRef.current = null;
    setWorkspaceDragView(null);
    setWorkspacePreviewOrder(null);
    if (!moved) return;

    suppressWorkspaceClickRef.current = true;
    window.setTimeout(() => {
      suppressWorkspaceClickRef.current = false;
    }, 0);
    if (!commit || !nextIds) return;

    const interaction = workspaceInteractionRef.current;
    const ids = interaction.workspaces.map((workspace) => workspace.id);
    if (nextIds.every((id, index) => id === ids[index])) return;
    const movedIndex = nextIds.indexOf(sourceId);
    const movedWorkspace = interaction.workspaces.find((workspace) => workspace.id === sourceId);
    setWorkspaceSettleId(sourceId);
    if (workspaceSettleTimerRef.current !== null) {
      window.clearTimeout(workspaceSettleTimerRef.current);
    }
    workspaceSettleTimerRef.current = window.setTimeout(() => {
      workspaceSettleTimerRef.current = null;
      setWorkspaceSettleId(null);
    }, WORKSPACE_REORDER_ANIMATION_MS);
    void interaction.reorderWorkspaces(nextIds).then((saved) => {
      if (saved && movedWorkspace) {
        setWorkspaceOrderAnnouncement(
          `已将 ${movedWorkspace.name} 移到第 ${movedIndex + 1} 位，共 ${nextIds.length} 个项目`
        );
      }
    });
  };

  const scrollWorkspaceDragIntoView = (drag: WorkspacePointerDrag) => {
    const scroller = sidebarScrollRef.current;
    if (!scroller) return;
    const rect = scroller.getBoundingClientRect();
    const distance = 40;
    const speed = 18;
    const delta = drag.lastY < rect.top + distance
      ? -speed
      : drag.lastY > rect.bottom - distance
        ? speed
        : 0;
    if (!delta) return;
    const previous = scroller.scrollTop;
    scroller.scrollTop += delta;
    if (scroller.scrollTop !== previous) updateWorkspaceDropTarget(drag, drag.lastY);
  };

  const startWorkspacePointer = (
    event: React.PointerEvent<HTMLDivElement>,
    workspace: Workspace
  ) => {
    if (!canReorderWorkspaces || workspaceDragRef.current || !event.isPrimary || event.button !== 0) return;
    const target = event.target as Element | null;
    const dragHandle = target?.closest(".group-drag-handle");
    if (event.pointerType === "touch" && !dragHandle) return;
    const button = target?.closest("button");
    if (button && !button.classList.contains("group-name") && !button.classList.contains("group-drag-handle")) {
      return;
    }
    const head = event.currentTarget;
    const controller = new AbortController();
    const drag: WorkspacePointerDrag = {
      pointerId: event.pointerId,
      sourceId: workspace.id,
      startX: event.clientX,
      startY: event.clientY,
      lastY: event.clientY,
      active: false,
      scrollTimer: null,
      head,
      controller,
      sourceHeight: 0,
      previewIds: null,
      overlayDeltaX: 0,
      overlayDeltaY: 0
    };
    workspaceDragRef.current = drag;

    window.addEventListener("pointermove", (moveEvent) => {
      if (moveEvent.pointerId !== drag.pointerId || workspaceDragRef.current !== drag) return;
      drag.lastY = moveEvent.clientY;
      if (!drag.active) {
        if (!hasWorkspaceDragMoved(
          drag.startX,
          drag.startY,
          moveEvent.clientX,
          moveEvent.clientY
        )) return;
        if (!workspaceInteractionRef.current.canReorder) {
          finishWorkspacePointer(drag, false);
          return;
        }
        drag.active = true;
        drag.overlayDeltaX = moveEvent.clientX - drag.startX;
        drag.overlayDeltaY = moveEvent.clientY - drag.startY;
        try {
          drag.head.setPointerCapture(drag.pointerId);
        } catch {
        }
        const headRect = drag.head.getBoundingClientRect();
        const groupRect = workspaceGroupRefs.current.get(drag.sourceId)?.getBoundingClientRect();
        drag.sourceHeight = groupRect?.height ?? headRect.height;
        setWorkspaceDragView({
          sourceId: drag.sourceId,
          sourceHeight: drag.sourceHeight,
          overlay: {
            name: workspace.name,
            kind: workspace.kind,
            left: headRect.left,
            top: headRect.top,
            width: headRect.width,
            height: headRect.height
          }
        });
        applyWorkspaceOverlayPosition(drag);
        updateWorkspaceDropTarget(drag, moveEvent.clientY);
        scrollWorkspaceDragIntoView(drag);
        drag.scrollTimer = window.setInterval(() => scrollWorkspaceDragIntoView(drag), 64);
      } else {
        drag.overlayDeltaX = moveEvent.clientX - drag.startX;
        drag.overlayDeltaY = moveEvent.clientY - drag.startY;
        applyWorkspaceOverlayPosition(drag);
      }
      moveEvent.preventDefault();
      updateWorkspaceDropTarget(drag, moveEvent.clientY);
      scrollWorkspaceDragIntoView(drag);
    }, { signal: controller.signal, passive: false });
    window.addEventListener("pointerup", (upEvent) => {
      if (upEvent.pointerId !== drag.pointerId) return;
      if (drag.active) upEvent.preventDefault();
      finishWorkspacePointer(drag, drag.active, upEvent.clientY);
    }, { signal: controller.signal, passive: false });
    window.addEventListener("pointercancel", (cancelEvent) => {
      if (cancelEvent.pointerId === drag.pointerId) finishWorkspacePointer(drag, false);
    }, { signal: controller.signal });
    window.addEventListener("blur", () => {
      finishWorkspacePointer(drag, false);
    }, { signal: controller.signal });
    window.addEventListener("keydown", (keyEvent) => {
      if (keyEvent.key !== "Escape" || workspaceDragRef.current !== drag) return;
      keyEvent.preventDefault();
      finishWorkspacePointer(drag, false);
    }, { signal: controller.signal });
  };

  const handleWorkspaceReorderKey = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    workspace: Workspace,
    index: number
  ) => {
    if (!canReorderWorkspaces) return;
    let offset = 0;
    if (event.key === "ArrowUp") offset = -1;
    else if (event.key === "ArrowDown") offset = 1;
    else if (event.key === "Home") offset = -index;
    else if (event.key === "End") offset = workspaces.length - index - 1;
    else return;
    event.preventDefault();
    event.stopPropagation();
    const ids = workspaces.map((item) => item.id);
    const nextIds = moveWorkspaceByOffset(ids, workspace.id, offset);
    if (nextIds.every((id, itemIndex) => id === ids[itemIndex])) return;
    const movedIndex = nextIds.indexOf(workspace.id);
    void reorderWorkspaces(nextIds).then((saved) => {
      if (saved) {
        setWorkspaceOrderAnnouncement(
          `已将 ${workspace.name} 移到第 ${movedIndex + 1} 位，共 ${nextIds.length} 个项目`
        );
      }
    });
  };

  useEffect(() => () => {
    const drag = workspaceDragRef.current;
    if (drag) {
      if (drag.scrollTimer !== null) window.clearInterval(drag.scrollTimer);
      drag.controller.abort();
      if (drag.head.hasPointerCapture(drag.pointerId)) {
        drag.head.releasePointerCapture(drag.pointerId);
      }
      workspaceDragRef.current = null;
    }
    for (const animation of workspaceAnimationsRef.current.values()) animation.cancel();
    workspaceAnimationsRef.current.clear();
    if (workspaceSettleTimerRef.current !== null) {
      window.clearTimeout(workspaceSettleTimerRef.current);
    }
  }, []);

  const startChat = async (workspaceId?: string) => {
    if (await createSession(workspaceId)) document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
  };
  const newSessionShortcut = shortcutDisplayText(appShortcuts.newSession, osStyle);
  const searchShortcut = shortcutDisplayText(appShortcuts.searchSessions, osStyle);
  const renderSession = (session: Session, inPinnedSection = false) => (
    <SessionRow key={session.id} session={session}
      isActive={activeSession?.id === session.id}
      sceneShortLabel={resolveSceneMeta(session.scene, scenes).shortLabel}
      showWorkspaceName={!inPinnedSection && (!bySpace || filter === "recent")}
      inPinnedSection={inPinnedSection}
      onSelect={(id) => void selectSession(id)}
      onRename={renameSession}
      onTogglePin={(id) => void togglePinSession(id)}
      onDelete={(id) => {
        setPendingDelete({ kind: "session", id, title: session.title });
      }}
    />
  );

  useEffect(() => {
    const saved = sidebarScrollSavedRef.current;
    if (saved === null) return;
    const frame = window.requestAnimationFrame(() => {
      if (sidebarScrollRef.current) sidebarScrollRef.current.scrollTop = saved;
      sidebarScrollSavedRef.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeSession?.id]);

  return (
    <>
      <aside className={`sidebar ${workspaceDragView ? "is-workspace-dragging" : ""}`}>
        <div className="sidebar-top-row">
          <div className="search-box">
            <Search size={15} />
            <input id="session-search" type="text" value={searchQuery} maxLength={512}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") setSearchQuery("");
                if (query && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  const rows = sidebarScrollRef.current?.querySelectorAll<HTMLButtonElement>("button.session-item");
                  if (!rows?.length) return;
                  e.preventDefault();
                  rows[e.key === "ArrowDown" ? 0 : rows.length - 1].focus();
                }
              }}
              placeholder="搜索会话…" aria-label="搜索会话标题或内容" />
            {searchQuery ? (
              <button onClick={() => setSearchQuery("")} aria-label="清空搜索"><X size={14} /></button>
            ) : searchShortcut ? <kbd>{searchShortcut}</kbd> : null}
          </div>
          <button
            type="button"
            className="new-chat-btn"
            disabled={runtimeStatus !== "online"}
            onClick={() => void startChat()}
            aria-label="新建对话"
            title={`在当前空间新建对话${newSessionShortcut ? `（${newSessionShortcut}）` : ""}`}
          >
            <Plus size={16} strokeWidth={2.2} />
            <span className="nav-caption">新建对话</span>
            {newSessionShortcut && <kbd className="nav-caption">{newSessionShortcut}</kbd>}
          </button>
        </div>
        <TaskButton />
        <AssistantSidebarSection />
        <div className="sidebar-scroll" ref={sidebarScrollRef} onKeyDown={event => {
          if (!query || event.nativeEvent.isComposing || !(event.target instanceof HTMLButtonElement)
            || !event.target.matches("button.session-item") || !["ArrowDown", "ArrowUp", "Escape"].includes(event.key)) return;
          event.preventDefault();
          const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button.session-item"));
          const next = rows.indexOf(event.target) + (event.key === "ArrowDown" ? 1 : -1);
          if (event.key === "Escape" || !rows[next]) document.getElementById("session-search")?.focus();
          else rows[next].focus();
        }}>
          <span className="sidebar-order-status" role="status" aria-live="polite">
            {workspaceOrderAnnouncement}
          </span>
          {!query && <div ref={filterRowRef} className="session-filter-row crea-sliding-tabs" role="group" aria-label="会话筛选">
            <span
              className={`crea-sliding-indicator${filterIndicator.ready ? " is-ready" : ""}${!filterIndicator.visible ? " is-hidden" : ""}`}
              aria-hidden="true"
              style={{
                "--indicator-x": `${filterIndicator.left}px`,
                "--indicator-w": `${filterIndicator.width}px`,
              } as React.CSSProperties}
            />
            {(["all", "recent", "pinned"] as const).map(key => (
              <button type="button" key={key} aria-pressed={filter === key} onClick={() => setSessionFilter(key)}>
                {{ all: "全部", recent: "最近", pinned: "置顶" }[key]}
              </button>
            ))}
            <button type="button" onClick={() => openFilter("attention")}>
              需处理{attentionItems.length > 0 && (
                <span className="sidebar-filter-badge" aria-label={`${attentionItems.length} 项待处理`}>
                  {attentionItems.length}
                </span>
              )}
            </button>
          </div>}
          {filter === "all" && !query && (activityStale || attentionItems.length > 0) && (
            <section className="attention-section" aria-label="待确认会话">
              <button
                type="button"
                className="attention-section-head"
                aria-expanded={!attentionCollapsed}
                onClick={() => setAttentionCollapsed(value => !value)}
              >
                <ShieldAlert size={14} aria-hidden="true" />
                <span className="attention-section-title">待确认</span>
                {activityStale
                  ? <span className="attention-stale">未同步</span>
                  : <span className="attention-count">{pendingItems.length}</span>}
                {attentionCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
              </button>
              {activityStale ? (
                <div className="attention-stale-body">
                  <span className="attention-stale-desc">待确认状态未同步，下方会话列表已完整保留</span>
                  <button type="button" className="attention-stale-note" onClick={() => openFilter("attention")}>
                    打开任务中心核对 →
                  </button>
                </div>
              ) : !attentionCollapsed && (
                <div className="attention-list">
                  {attentionItems.map((item) => {
                    const targets = attentionTargetsForItem(item);
                    const multiTarget = item.totalTargets > 1 && targets.length > 1;
                    const targetsOpen = multiTarget && expandedAttentionSessionId === item.session.id;
                    return (
                      <div key={item.session.id} className="attention-entry">
                        <div className="attention-row-shell">
                          <button
                            type="button"
                            className={`attention-item ${activeSession?.id === item.session.id ? "active" : ""}`}
                            aria-current={activeSession?.id === item.session.id ? "page" : undefined}
                            title={`${item.session.title} · ${item.session.workspaceName} · ${attentionTargetSummary(item)}`}
                            onClick={() => {
                              sidebarScrollSavedRef.current = sidebarScrollRef.current?.scrollTop ?? 0;
                              if (multiTarget) {
                                setExpandedAttentionSessionId(targetsOpen ? null : item.session.id);
                              } else {
                                setExpandedAttentionSessionId(null);
                                jumpPending(item, targets[0]);
                              }
                            }}
                          >
                            <span className="attention-item-title">{item.session.title}</span>
                            <span className="attention-item-meta">
                              <span>{item.session.workspaceName}</span>
                              <span aria-hidden="true">·</span>
                              <span className="attention-item-action">{attentionTargetSummary(item)}</span>
                            </span>
                          </button>
                          {multiTarget && (
                            <button
                              type="button"
                              className="attention-target-toggle"
                              aria-expanded={targetsOpen}
                              aria-label={`选择「${item.session.title}」的具体待确认目标`}
                              onClick={() => setExpandedAttentionSessionId(targetsOpen ? null : item.session.id)}
                            >
                              {targetsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            </button>
                          )}
                        </div>
                        {targetsOpen && (
                          <div className="attention-target-list" role="group" aria-label={`${item.session.title} 的待确认目标`}>
                            {targets.map((target: PendingApprovalTarget) => (
                              <button
                                key={target.approvalId}
                                type="button"
                                className="attention-target-btn"
                                onClick={() => {
                                  sidebarScrollSavedRef.current = sidebarScrollRef.current?.scrollTop ?? 0;
                                  setExpandedAttentionSessionId(null);
                                  jumpPending(item, target);
                                }}
                              >
                                <span className="attention-target-label">
                                  {target.label || (target.dagNodeId ? `人工确认节点 ${target.dagNodeId}` : target.approvalId)}
                                </span>
                                {target.dagNodeId && <span className="attention-target-tag">流程节点</span>}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {pendingItems.length > ATTENTION_PREVIEW_LIMIT && (
                    <button
                      type="button"
                      className="attention-more"
                      onClick={() => openFilter("pending")}
                    >
                      查看其余 {pendingItems.length - ATTENTION_PREVIEW_LIMIT} 项待确认 →
                    </button>
                  )}
                </div>
              )}
            </section>
          )}
          {filter !== "recent" && visiblePinnedSessions.length > 0 && (
            <section className="pinned-sessions-section" aria-label="置顶会话">
              <div className="pinned-section-title">置顶</div>
              <div className="pinned-sessions-list">
                {visiblePinnedSessions.map((session) => renderSession(session, true))}
              </div>
            </section>
          )}
          {filter === "pinned" && !visiblePinnedSessions.length && <p className="nav-empty">尚无置顶会话</p>}
          {filter === "recent" && recentSessions.map(session => renderSession(session))}
          <div className="nav-group-title" hidden={filter !== "all"}>
            <span>{query ? "搜索结果" : bySpace ? "工作空间" : "最近会话"}</span>
            <button title={bySpace ? "按时间排序" : "按空间分组"} aria-label={bySpace ? "按时间排序" : "按空间分组"}
              onClick={() => setSessionGroupMode(bySpace ? "time" : "space")}>
              {bySpace ? <ArrowDownWideNarrow size={15} /> : <Folders size={15} />}
            </button>
            <button title="新建工作空间" aria-label="新建工作空间" onClick={() => setSpaceModalOpen(true)}>
              <FolderPlus size={16} />
            </button>
          </div>
          {filter !== "all" ? null : query && !sessions.length ? (
            <div className="nav-empty" role="status">
              {runtimeStatus !== "online" ? "服务未连接，暂时无法搜索" :
                matches?.query !== query ? "正在搜索…" : matches.failed ? (
                  <>搜索失败 <button type="button" className="btn btn-subtle" onClick={() => {
                    setMatches(null);
                    setSearchAttempt(value => value + 1);
                  }}>重试</button></>
                ) : "没有匹配的会话"}
            </div>
          ) : !bySpace ? (
            visibleUnpinnedSessions.length
              ? visibleUnpinnedSessions.map((session) => renderSession(session))
              : (!visiblePinnedSessions.length && !attentionItems.length ? <p className="nav-empty">暂无会话</p> : null)
          ) : orderedWorkspaces.map((ws) => {
            const items = groups.get(ws.id) ?? [];
            if (query && !items.length) return null;
            const collapsed = !query && !!collapsedSpaces[ws.id];
            const active = activeWorkspace?.id === ws.id;
            const preview = previewSessionGroup(items, {
              searching: Boolean(query),
              expanded: expandedSessionGroups[ws.id],
              activeSessionId: activeSession?.id
            });
            const dragging = workspaceDragView?.sourceId === ws.id;
            const settling = workspaceSettleId === ws.id;
            return (
              <div
                className={`session-group${dragging ? " workspace-drag-placeholder" : ""}`}
                key={ws.id}
                style={dragging ? { height: workspaceDragView.sourceHeight } : undefined}
                ref={(node) => {
                  if (node) workspaceGroupRefs.current.set(ws.id, node);
                  else workspaceGroupRefs.current.delete(ws.id);
                }}
              >
                <div
                  className={`session-group-head ${active ? "active" : ""}${settling ? " workspace-drop-settling" : ""}`}
                  onPointerDown={(event) => startWorkspacePointer(event, ws)}
                >
                  <button className="group-collapse" disabled={!!query || !items.length}
                    aria-label={`${collapsed ? "展开" : "收起"}${ws.name}`} aria-expanded={!collapsed}
                    onClick={() => toggleSpaceCollapsed(ws.id)}>
                    <ChevronRight size={13} />
                  </button>
                  <button className="group-name" title={ws.rootPath ?? ws.name}
                    onClick={(event) => {
                      if (suppressWorkspaceClickRef.current) {
                        event.preventDefault();
                        event.stopPropagation();
                        return;
                      }
                      void selectWorkspace(ws.id);
                    }}>
                    {ws.kind === "coding"
                      ? <Folder size={15} aria-hidden="true" />
                      : <UserRound size={14} />}
                    <span>{ws.name}</span>
                  </button>
                  {!query && (
                    <button
                      type="button"
                      className="group-drag-handle"
                      disabled={!canReorderWorkspaces}
                      aria-label={`调整 ${ws.name} 的顺序`}
                      title={canReorderWorkspaces ? "拖动，或用方向键调整顺序" : "当前无法调整项目顺序"}
                      onKeyDown={(event) => handleWorkspaceReorderKey(event, ws, workspaces.indexOf(ws))}
                    >
                      <GripVertical size={13} />
                    </button>
                  )}
                  {ws.id !== "personal" && (
                    <button className="tiny-del-btn" title="删除工作空间" aria-label={`删除工作空间 ${ws.name}`}
                      onClick={() => {
                        setPendingDelete({ kind: "workspace", id: ws.id, name: ws.name });
                      }}>
                      <Trash2 size={13} />
                    </button>
                  )}
                  <button className="group-add-btn" title={`在 ${ws.name} 中新建对话`}
                    aria-label={`在 ${ws.name} 中新建对话`} onClick={() => void startChat(ws.id)}>
                    <Plus size={15} />
                  </button>
                </div>
                {!dragging && !collapsed && preview.visible.length > 0 && (
                  <div className="session-group-list">{preview.visible.map((session) => renderSession(session))}</div>
                )}
                {!dragging && !collapsed && preview.canToggle && (
                  <button
                    type="button"
                    className="session-group-expand-btn"
                    aria-expanded={preview.showAll}
                    title={preview.showAll
                      ? `收起，仅显示 ${Math.min(items.length, SESSION_GROUP_PREVIEW_LIMIT)} 条会话`
                      : `再显示 ${preview.hiddenCount} 条会话`}
                    onClick={() => setExpandedSessionGroups((previous) => ({
                      ...previous,
                      [ws.id]: !preview.showAll
                    }))}
                  >
                    {preview.showAll ? "收起显示" : "展开显示"}
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {/* 底部温和更新提示条与插件状态卡 */}
        <div className="sidebar-footer">
          {showUpdateBanner && (
            <div className="update-banner" role="status">
              <div className="update-banner-head">
                <span className="update-banner-title">
                  {rollbackBanner
                    ? "更新失败，已恢复旧版"
                    : updateFlowPhase
                      ? `正在更新 ${formatVersionTag(activeUpdate?.version)}`
                      : activeUpdate?.phase === "ready"
                        ? `新版本 ${formatVersionTag(activeUpdate.version)} ${updateTask.ready ? "已就绪" : "已下载"}`
                        : `✨ 发现新版本 ${formatVersionTag(updateCheckResult?.latestVersion)}`}
                </span>
                {rollbackBanner ? (
                  <button
                    type="button"
                    className="update-banner-close"
                    title="关闭提示"
                    aria-label="关闭更新失败提示"
                    onClick={dismissUpdateRollback}
                  >
                    ×
                  </button>
                ) : !updateFlowPhase && (
                  <button
                    type="button"
                    className="update-banner-close"
                    title="此版本不再提醒"
                    aria-label="关闭更新提醒"
                    onClick={dismissUpdateBanner}
                  >
                    ×
                  </button>
                )}
              </div>

              {rollbackBanner ? (
                <>
                  <div className="update-banner-sub">
                    {rollbackBanner.version
                      ? `v${rollbackBanner.version.replace(/^v/i, "")} 未能完成启动确认，已自动恢复旧版`
                      : "新版本未能完成启动确认，已自动恢复旧版"}
                  </div>
                  <button
                    type="button"
                    className="update-banner-action"
                    onClick={() => rollbackBanner.packagePath
                      ? void openUpdatePackage(rollbackBanner.packagePath)
                      : openSettings("about")}
                  >
                    {rollbackBanner.packagePath ? "打开安装包 →" : "查看详情 →"}
                  </button>
                </>
              ) : updateFlowPhase ? (
                <>
                  <div
                    className={`update-banner-progress${updateFlowPercent === null ? " is-indeterminate" : ""}`}
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={updateFlowPercent ?? undefined}
                    aria-label="更新进度"
                  >
                    <div
                      className="update-banner-progress-fill"
                      style={{ width: `${updateFlowPercent ?? 40}%` }}
                    />
                  </div>
                  <div className="update-banner-sub">{updateFlowText}</div>
                  <button
                    type="button"
                    className="update-banner-action"
                    onClick={() => openSettings("about")}
                  >
                    查看进度 →
                  </button>
                </>
              ) : updateTask.notice ? (
                <>
                  <div className="update-banner-sub">{updateTask.notice}</div>
                  <button type="button" className="update-banner-action" onClick={() => openSettings("about")}>
                    查看更新 →
                  </button>
                </>
              ) : activeUpdate?.phase === "ready" ? (
                <>
                  <div className="update-banner-sub">
                    {activeUpdate.requiresManualInstall
                      ? "自动安装没有完成，请手动运行已下载的安装包"
                      : "安装包已下载并校验完成，重启后完成升级"}
                  </div>
                  <button
                    type="button"
                    className="update-banner-action"
                    onClick={() => setPendingUpdateAction(activeUpdate.requiresManualInstall ? "open" : "install")}
                  >
                    {activeUpdate.requiresManualInstall ? "打开安装包 →" : "重启并安装 →"}
                  </button>
                </>
              ) : (
                <>
                  <div className="update-banner-sub">
                    当前 {formatVersionTag(updateCheckResult?.currentVersion)}，点击查看更新说明与下载
                  </div>
                  <button
                    type="button"
                    className="update-banner-action"
                    onClick={() => openSettings("about")}
                  >
                    查看详情 →
                  </button>
                </>
              )}
            </div>
          )}

          <div className="sidebar-footer-row">
            <button className="sidebar-settings-link" onClick={() => openSettings("models")} title="打开设置中心">
              <Settings2 size={16} />设置
            </button>
            <button
              type="button"
              className="sidebar-import-btn"
              disabled={runtimeStatus !== "online"}
              onClick={() => setImportDialogOpen(true)}
              aria-label="导入 Agent 会话"
              title="导入 Claude Code 或 Codex 的本机会话"
            >
              <History size={15} /><span className="nav-caption">导入会话</span>
            </button>
          </div>
        </div>
      </aside>

      {pendingDelete && (
        <ConfirmDialog
          tone="danger"
          title={pendingDelete.kind === "session" ? "删除会话" : "删除工作空间"}
          description={
            pendingDelete.kind === "session"
              ? "删除后将同时清除该会话的消息记录、上下文摘要与关联记录，且无法恢复。"
              : "该工作空间内的所有会话与记录都会被删除，且无法恢复。"
          }
          detail={
            pendingDelete.kind === "session"
              ? `会话：${pendingDelete.title}`
              : `工作空间：${pendingDelete.name}`
          }
          confirmLabel={pendingDelete.kind === "session" ? "删除会话" : "删除空间"}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const target = pendingDelete;
            setPendingDelete(null);
            if (target.kind === "session") void deleteSession(target.id);
            else void deleteWorkspace(target.id);
          }}
        />
      )}

      <UpdateInstallConfirmDialog
        open={pendingUpdateAction !== null}
        action={pendingUpdateAction ?? "install"}
        download={activeUpdate}
        result={updateCheckResult}
        platformText={platformInfo?.platform === "darwin"
          ? "macOS ARM64"
          : platformInfo?.platform === "win32"
            ? "Windows x64"
            : platformInfo?.platform ?? "当前桌面平台"}
        onCancel={() => setPendingUpdateAction(null)}
        onConfirm={() => {
          const action = pendingUpdateAction;
          setPendingUpdateAction(null);
          if (action === "open") void openUpdatePackage();
          else if (action === "install") void installAppUpdate();
        }}
      />

      <ExternalSessionImportDialog open={importDialogOpen} onClose={() => setImportDialogOpen(false)} />

      {/* 新建工作空间弹窗 */}
      {spaceModalOpen && (
        <dialog className="workspace-dialog" ref={spaceDialog} aria-label="新建工作空间"
          onCancel={event => {
            event.preventDefault();
            if (!submittingSpace) setSpaceModalOpen(false);
          }}
          onClick={event => {
            if (event.target === event.currentTarget && !submittingSpace) setSpaceModalOpen(false);
          }}>
          <form
            className="dialog-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateSpaceSubmit}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>新建工作空间</strong>
              <button type="button" className="icon-btn" aria-label="关闭" title="关闭" disabled={submittingSpace} onClick={() => setSpaceModalOpen(false)}>
                ✕
              </button>
            </div>

            <div className="form-grid">
              <div className="form-field">
                <span className="form-label">空间类型</span>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className={`btn ${spaceKind === "coding" ? "btn-accent" : "btn-subtle"}`}
                    style={{ flex: 1, justifyContent: "center" }}
                    onClick={() => setSpaceKind("coding")}
                  >
                    项目工作空间
                  </button>
                  <button
                    type="button"
                    className={`btn ${spaceKind === "personal" ? "btn-accent" : "btn-subtle"}`}
                    style={{ flex: 1, justifyContent: "center" }}
                    onClick={() => setSpaceKind("personal")}
                  >
                    个人助手空间
                  </button>
                </div>
              </div>

              {spaceKind === "coding" && (
                <div className="form-field">
                  <span className="form-label">授权本机项目目录</span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      className="form-input"
                      style={{ flex: 1 }}
                      value={spaceRootPath}
                      onChange={(e) => setSpaceRootPath(e.target.value)}
                      placeholder="例如：D:\\projects\\my-app"
                      required
                    />
                    <button type="button" className="btn btn-subtle" onClick={() => void handlePickDirectory()}>
                      选择目录
                    </button>
                  </div>
                </div>
              )}

              <label className="form-field">
                <span className="form-label">空间显示名称</span>
                <input
                  className="form-input"
                  value={spaceName}
                  onChange={(e) => setSpaceName(e.target.value)}
                  placeholder={spaceKind === "coding" ? "例如：creaone-api" : "例如：日常办公与周报"}
                  required
                />
              </label>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" className="btn btn-subtle" disabled={submittingSpace} onClick={() => setSpaceModalOpen(false)}>
                取消
              </button>
              <button type="submit" className="btn btn-accent" disabled={submittingSpace}>
                {submittingSpace ? "创建中…" : "确认创建"}
              </button>
            </div>
          </form>
        </dialog>
      )}
      {workspaceDragView && createPortal(
        <div
          ref={(node) => {
            workspaceDragOverlayRef.current = node;
            const drag = workspaceDragRef.current;
            if (node && drag) applyWorkspaceOverlayPosition(drag);
          }}
          className="workspace-drag-overlay"
          style={{
            left: workspaceDragView.overlay.left,
            top: workspaceDragView.overlay.top,
            width: workspaceDragView.overlay.width,
            height: workspaceDragView.overlay.height
          }}
          aria-hidden="true"
        >
          <span className="workspace-drag-overlay-icon">
            {workspaceDragView.overlay.kind === "coding"
              ? <Folder size={15} />
              : <UserRound size={15} />}
          </span>
          <span className="workspace-drag-overlay-name">{workspaceDragView.overlay.name}</span>
          <GripVertical size={13} />
        </div>,
        document.body
      )}
    </>
  );
};
