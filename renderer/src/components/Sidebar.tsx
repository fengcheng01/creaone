/**
 * 左侧工作空间与历史会话导航栏组件
 * 支持工作空间切换/创建/删除、FTS5 全文检索、按空间分组折叠 + 组内新建 + 一键切换按时间、底部设置入口
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { resolveSceneMeta, type Session, type WorkspaceKind } from "../types/contract";
import {
  ArrowDownWideNarrow, ChevronRight, Folder, FolderPlus, Folders, Pencil, Plus,
  History, Search, Settings2, SquarePen, Trash2, UserRound, X
} from "lucide-react";
import { TaskButton, SessionStatus } from "./TaskCenter";
import { ConfirmDialog } from "./ConfirmDialog";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import {
  formatUpdateProgress,
  formatUpdateStageText,
  formatVersionTag,
  shouldShowUpdateBanner,
  updateTaskView
} from "../utils/browserUpdate";
import { ExternalSessionImportDialog } from "./ExternalSessionImportDialog";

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
  onSelect: (sessionId: string) => void;
  onRename: (sessionId: string, title: string) => Promise<Session | null>;
  onDelete: (sessionId: string) => void;
}

/** 复用会话列表行组件：支持悬停重命名按钮与双击标题内联编辑 */
const SessionRow: React.FC<SessionRowProps> = React.memo(function SessionRow({
  session,
  isActive,
  sceneShortLabel,
  showWorkspaceName = false,
  onSelect,
  onRename,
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
            <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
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
        title={`${session.title} · ${sceneShortLabel} · ${formatRelativeTime(session.updatedAt)}`}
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
    runtimeStatus,
    activeWorkspace,
    sessions: allSessions,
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
    selectSession,
    createSession,
    renameSession,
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
    openUpdatePackage
  } = useWorkbench();

  const activeUpdate = appUpdateDownload;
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
  const [spaceModalOpen, setSpaceModalOpen] = useState(false);
  const [spaceKind, setSpaceKind] = useState<WorkspaceKind>("coding");
  const [spaceName, setSpaceName] = useState("");
  const [spaceRootPath, setSpaceRootPath] = useState("");
  const [submittingSpace, setSubmittingSpace] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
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
  const [matches, setMatches] = useState<{ query: string; ids: Set<string> } | null>(null);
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
        setMatches({ query, ids: new Set() });
        pushToast(err instanceof Error ? err.message : "搜索会话失败", "error");
      }
    }, 150);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query, runtimeStatus, sessionCount, pushToast]);

  const sessions = useMemo(() => query
    ? allSessions.filter((s) => matches?.query === query && matches.ids.has(s.id))
    : allSessions, [allSessions, query, matches]);
  const groups = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const s of sessions) {
      const group = map.get(s.workspaceId) ?? [];
      group.push(s);
      map.set(s.workspaceId, group);
    }
    return map;
  }, [sessions]);
  const bySpace = sessionGroupMode === "space";
  const startChat = async (workspaceId?: string) => {
    if (await createSession(workspaceId)) document.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
  };
  const modifier = osStyle === "mac" ? "⌘" : "Ctrl+";
  const renderSession = (session: Session) => (
    <SessionRow key={session.id} session={session}
      isActive={activeSession?.id === session.id}
      sceneShortLabel={resolveSceneMeta(session.scene, scenes).shortLabel}
      showWorkspaceName={!bySpace}
      onSelect={(id) => void selectSession(id)}
      onRename={renameSession}
      onDelete={(id) => {
        setPendingDelete({ kind: "session", id, title: session.title });
      }}
    />
  );

  return (
    <>
      <aside className="sidebar">
        <div className="sidebar-primary-split">
          <button className="new-chat-btn" disabled={runtimeStatus !== "online"}
            onClick={() => void startChat()} title="在当前空间新建对话">
            <SquarePen size={16} /> 新建对话 <kbd>{modifier}N</kbd>
          </button>
          <button
            type="button"
            className="sidebar-import-btn"
            disabled={runtimeStatus !== "online"}
            onClick={() => setImportDialogOpen(true)}
            aria-label="导入 Agent 会话"
            title="导入 Claude Code 或 Codex 的本机会话"
          >
            <History size={15} />
          </button>
        </div>
        <div className="search-box">
          <Search size={16} />
          <input id="session-search" type="text" value={searchQuery} maxLength={512}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) setSearchQuery("");
            }}
            placeholder="搜索会话" aria-label="搜索会话标题或内容" />
          {searchQuery ? (
            <button onClick={() => setSearchQuery("")} aria-label="清空搜索"><X size={14} /></button>
          ) : <kbd>{modifier}K</kbd>}
        </div>
        <TaskButton />
        <div className="nav-group-title">
          <span>{query ? "搜索结果" : bySpace ? "工作空间" : "最近会话"}</span>
          <button title={bySpace ? "按时间排序" : "按空间分组"} aria-label={bySpace ? "按时间排序" : "按空间分组"}
            onClick={() => setSessionGroupMode(bySpace ? "time" : "space")}>
            {bySpace ? <ArrowDownWideNarrow size={15} /> : <Folders size={15} />}
          </button>
          <button title="新建工作空间" aria-label="新建工作空间" onClick={() => setSpaceModalOpen(true)}>
            <FolderPlus size={16} />
          </button>
        </div>
        <div className="sidebar-scroll">
          {query && !sessions.length ? (
            <p className="nav-empty">{matches?.query === query ? "没有匹配的会话" : "正在搜索…"}</p>
          ) : !bySpace ? (
            sessions.length ? sessions.map(renderSession) : <p className="nav-empty">暂无会话</p>
          ) : workspaces.map((ws) => {
            const items = groups.get(ws.id) ?? [];
            if (query && !items.length) return null;
            const collapsed = !query && !!collapsedSpaces[ws.id];
            const active = activeWorkspace?.id === ws.id;
            return (
              <div className="session-group" key={ws.id}>
                <div className={`session-group-head ${active ? "active" : ""}`}>
                  <button className="group-collapse" disabled={!!query || !items.length}
                    aria-label={`${collapsed ? "展开" : "收起"}${ws.name}`} aria-expanded={!collapsed}
                    onClick={() => toggleSpaceCollapsed(ws.id)}>
                    <ChevronRight size={13} />
                  </button>
                  <button className="group-name" title={ws.rootPath ?? ws.name}
                    onClick={() => void selectWorkspace(ws.id)}>
                    {ws.kind === "coding" ? <Folder size={15} /> : <UserRound size={15} />}
                    <span>{ws.name}</span>
                  </button>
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
                {!collapsed && items.length > 0 && <div className="session-group-list">{items.map(renderSession)}</div>}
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
                    onClick={() => void (activeUpdate.requiresManualInstall ? openUpdatePackage() : installAppUpdate())}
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

          <button className="sidebar-settings-link" onClick={() => openSettings("models")} title="打开设置中心">
            <Settings2 size={16} />设置
          </button>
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

      <ExternalSessionImportDialog open={importDialogOpen} onClose={() => setImportDialogOpen(false)} />

      {/* 新建工作空间弹窗 */}
      {spaceModalOpen && (
        <div className="modal-backdrop" onClick={() => setSpaceModalOpen(false)}>
          <form
            className="dialog-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleCreateSpaceSubmit}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>新建工作空间</strong>
              <button type="button" className="icon-btn" onClick={() => setSpaceModalOpen(false)}>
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
              <button type="button" className="btn btn-subtle" onClick={() => setSpaceModalOpen(false)}>
                取消
              </button>
              <button type="submit" className="btn btn-accent" disabled={submittingSpace}>
                {submittingSpace ? "创建中…" : "确认创建"}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
};
