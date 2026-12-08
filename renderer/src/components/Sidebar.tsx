/**
 * 左侧工作空间与历史会话导航栏组件
 * 支持工作空间切换/创建/删除、FTS5 全文检索、按空间分组折叠 + 组内新建 + 一键切换按时间、底部插件状态卡
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { isPluginError, resolveSceneMeta, type Session, type WorkspaceKind } from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import { formatVersionTag, shouldShowUpdateBanner } from "../utils/browserUpdate";

/** 格式化相对时间展示 */
function formatRelativeTime(isoString: string): string {
  const ts = Date.parse(isoString);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 7) return `${days} 天前`;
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
const SessionRow: React.FC<SessionRowProps> = ({
  session,
  isActive,
  sceneShortLabel,
  showWorkspaceName = false,
  onSelect,
  onRename,
  onDelete
}) => {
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
        <div className="session-meta">
          <span className="scene-chip">{sceneShortLabel}</span>
          {showWorkspaceName && (
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {session.workspaceName}
            </span>
          )}
          <span style={{ marginLeft: "auto", flexShrink: 0 }}>
            {formatRelativeTime(session.updatedAt)}
          </span>
        </div>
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
          ✎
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
          ✕
        </button>
      </div>
    </div>
  );
};

export const Sidebar: React.FC = () => {
  const {
    workspaces,
    activeWorkspace,
    sessions,
    activeSession,
    scenes,
    sessionGroupMode,
    collapsedSpaces,
    searchQuery,
    plugins,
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
    dismissUpdateBanner
  } = useWorkbench();

  // 新建工作空间弹窗状态
  const [spaceModalOpen, setSpaceModalOpen] = useState(false);
  const [spaceKind, setSpaceKind] = useState<WorkspaceKind>("coding");
  const [spaceName, setSpaceName] = useState("");
  const [spaceRootPath, setSpaceRootPath] = useState("");
  const [submittingSpace, setSubmittingSpace] = useState(false);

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

  /** 统计插件健康状态 */
  const pluginStats = useMemo(() => {
    const healthy = plugins.filter((p) => !isPluginError(p));
    const enabled = healthy.filter((p) => p.enabled).length;
    const errored = plugins.filter((p) => isPluginError(p)).length;
    return { total: healthy.length, enabled, errored };
  }, [plugins]);

  /** 按空间分组统计会话 */
  const groupedSessions = useMemo(() => {
    const map = new Map<string, typeof sessions>();
    for (const s of sessions) {
      const list = map.get(s.workspaceId) ?? [];
      list.push(s);
      map.set(s.workspaceId, list);
    }
    // 先按 workspaces 顺序展示已有空间，再兜底未在列表中的空间
    const groups: Array<{
      workspaceId: string;
      workspaceName: string;
      kind: WorkspaceKind;
      items: typeof sessions;
    }> = [];

    for (const ws of workspaces) {
      const items = map.get(ws.id) ?? [];
      if (items.length > 0) {
        groups.push({
          workspaceId: ws.id,
          workspaceName: ws.name,
          kind: ws.kind,
          items
        });
        map.delete(ws.id);
      }
    }

    for (const [workspaceId, items] of map.entries()) {
      groups.push({
        workspaceId,
        workspaceName: items[0]?.workspaceName ?? "未命名空间",
        kind: items[0]?.workspaceKind ?? "personal",
        items
      });
    }
    return groups;
  }, [sessions, workspaces]);

  return (
    <>
      <aside className="sidebar">
        {/* 顶部操作按钮：新建对话 + 新建空间 */}
        <div className="sidebar-actions">
          <button
            type="button"
            className="new-chat-btn"
            onClick={() => void createSession()}
            title="在当前工作空间新建会话"
          >
            <span>+ 新建对话</span>
          </button>
          <button
            type="button"
            className="new-space-btn"
            onClick={() => setSpaceModalOpen(true)}
            title="创建新的项目或个人工作空间"
          >
            <span>+ 空间</span>
          </button>
        </div>

        {/* FTS5 实时关键词搜索框 */}
        <div className="search-box">
          <span style={{ color: "var(--text-muted)" }}>⌕</span>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="检索历史会话内容或标题..."
          />
          {searchQuery && (
            <button
              type="button"
              style={{ fontSize: 11, color: "var(--text-muted)", padding: "0 4px" }}
              onClick={() => setSearchQuery("")}
              title="清空搜索"
            >
              ✕
            </button>
          )}
          <span className="fts-tag">FTS5</span>
        </div>

        <div className="sidebar-scroll">
          {/* 工作空间列表 */}
          <div>
            <div className="nav-group-title">
              <span>工作空间</span>
              <span>项目 / 个人</span>
            </div>
            {workspaces.length === 0 ? (
              <div style={{ padding: "8px", fontSize: 12, color: "var(--text-muted)" }}>
                暂无工作空间
              </div>
            ) : (
              workspaces.map((ws) => (
                <div key={ws.id} className="nav-item-wrap">
                  <button
                    type="button"
                    className={`nav-item ${activeWorkspace?.id === ws.id ? "active" : ""}`}
                    onClick={() => void selectWorkspace(ws.id)}
                    title={ws.rootPath ?? ws.name}
                  >
                    <span>{ws.kind === "coding" ? "⌘" : "◈"}</span>
                    <span className="nav-name">{ws.name}</span>
                    <span className="sub">{ws.kind === "coding" ? "项目" : "个人"}</span>
                  </button>
                  <button
                    type="button"
                    className="tiny-del-btn"
                    title="删除该工作空间"
                    onClick={() => void deleteWorkspace(ws.id)}
                  >
                    ✕
                  </button>
                </div>
              ))
            )}
          </div>

          {/* 最近会话（按空间分组折叠 / 按时间平铺） */}
          <div>
            <div className="nav-group-title">
              <span>
                最近会话 <span style={{ fontWeight: 400 }}>({sessions.length})</span>
              </span>
              <div className="view-mode-switch" title="切换会话分组方式">
                <button
                  type="button"
                  className={`view-mode-btn ${sessionGroupMode === "space" ? "active" : ""}`}
                  onClick={() => setSessionGroupMode("space")}
                >
                  按空间
                </button>
                <button
                  type="button"
                  className={`view-mode-btn ${sessionGroupMode === "time" ? "active" : ""}`}
                  onClick={() => setSessionGroupMode("time")}
                >
                  按时间
                </button>
              </div>
            </div>

            {sessions.length === 0 ? (
              <div style={{ padding: "10px 8px", fontSize: 12, color: "var(--text-muted)" }}>
                {searchQuery.trim() ? "无匹配的历史会话" : "暂无历史会话，点击上方「+ 新建对话」开始"}
              </div>
            ) : sessionGroupMode === "time" ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {sessions.map((s) => (
                  <SessionRow
                    key={s.id}
                    session={s}
                    isActive={activeSession?.id === s.id}
                    sceneShortLabel={resolveSceneMeta(s.scene, scenes).shortLabel}
                    showWorkspaceName
                    onSelect={(id) => void selectSession(id)}
                    onRename={renameSession}
                    onDelete={(id) => void deleteSession(id)}
                  />
                ))}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {groupedSessions.map((grp) => {
                  const isCollapsed = !searchQuery.trim() && !!collapsedSpaces[grp.workspaceId];
                  return (
                    <div
                      key={grp.workspaceId}
                      className={`session-group ${isCollapsed ? "collapsed" : ""}`}
                    >
                      <div className="session-group-head">
                        <button
                          type="button"
                          className="session-group-toggle"
                          onClick={() => toggleSpaceCollapsed(grp.workspaceId)}
                        >
                          <span>{isCollapsed ? "▸" : "▾"}</span>
                          <span>{grp.kind === "coding" ? "⌘" : "◈"}</span>
                          <span className="name">{grp.workspaceName}</span>
                          <span className="session-group-cnt">{grp.items.length}</span>
                        </button>
                        <button
                          type="button"
                          className="group-add-btn"
                          title={`在 ${grp.workspaceName} 中新建会话`}
                          onClick={() => void createSession(grp.workspaceId)}
                        >
                          +
                        </button>
                      </div>

                      <div className="session-group-list">
                        {grp.items.map((s) => (
                          <SessionRow
                            key={s.id}
                            session={s}
                            isActive={activeSession?.id === s.id}
                            sceneShortLabel={resolveSceneMeta(s.scene, scenes).shortLabel}
                            onSelect={(id) => void selectSession(id)}
                            onRename={renameSession}
                            onDelete={(id) => void deleteSession(id)}
                          />
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* 底部温和更新提示条与插件状态卡 */}
        <div className="sidebar-footer">
          {shouldShowUpdateBanner(updateCheckResult, updateBannerDismissed) && updateCheckResult && (
            <div className="update-banner" role="status">
              <div className="update-banner-head">
                <span className="update-banner-title">
                  ✨ 发现新版本 {formatVersionTag(updateCheckResult.latestVersion)}
                </span>
                <button
                  type="button"
                  className="update-banner-close"
                  title="本轮不再提醒"
                  aria-label="关闭更新提醒"
                  onClick={dismissUpdateBanner}
                >
                  ×
                </button>
              </div>
              <div className="update-banner-sub">
                当前 {formatVersionTag(updateCheckResult.currentVersion)}，点击查看更新说明与下载
              </div>
              <button
                type="button"
                className="update-banner-action"
                onClick={() => openSettings("about")}
              >
                查看详情 →
              </button>
            </div>
          )}

          <button
            type="button"
            className="plugin-status-card"
            onClick={() => openSettings("plugins")}
          >
            <div className="top">
              <span>
                已启用插件{" "}
                <span style={{ color: "var(--accent)" }}>
                  {pluginStats.enabled}/{pluginStats.total}
                </span>
              </span>
              <span style={{ fontSize: 11, color: pluginStats.errored > 0 ? "var(--amber)" : "var(--green)" }}>
                ● {pluginStats.errored > 0 ? `${pluginStats.errored} 异常隔离` : "正常"}
              </span>
            </div>
            <div className="bot">点击管理内置插件、自定义 Skill 与两级记忆</div>
          </button>
        </div>
      </aside>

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
                    ⌘ 项目工作空间
                  </button>
                  <button
                    type="button"
                    className={`btn ${spaceKind === "personal" ? "btn-accent" : "btn-subtle"}`}
                    style={{ flex: 1, justifyContent: "center" }}
                    onClick={() => setSpaceKind("personal")}
                  >
                    ◈ 个人助手空间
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
