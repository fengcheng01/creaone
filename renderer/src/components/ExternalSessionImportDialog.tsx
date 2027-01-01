import { focusAdjacentButton } from "../utils/buttonNavigation";
import { Select } from "./ui/Select";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot, Check, CircleAlert, Clock3, FolderOpen, History, LoaderCircle, RefreshCw, Search, ShieldAlert, X
} from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import {
  effectiveExternalImportWorkspace, externalImportPreviewCurrent, externalSessionSourceKey
} from "../utils/externalSessionImport";
import type {
  ExternalSessionHarness, ExternalSessionPreview, ExternalSessionSummary
} from "../types/contract";

interface ExternalSessionImportDialogProps {
  open: boolean;
  onClose: () => void;
}

const harnessTabs: Array<{ id: ExternalSessionHarness; label: string; hint: string }> = [
  { id: "claude-code", label: "Claude Code", hint: "读取当前 Claude 配置目录中的本机会话" },
  { id: "codex", label: "Codex", hint: "通过 Codex App Server 只读列出本机会话" },
];

function formatTime(value?: string) {
  if (!value) return "时间未知";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "时间未知";
  return date.toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
  });
}

function activeLabel(value: boolean | null) {
  if (value === true) return "原会话运行中";
  if (value === false) return "原会话已停止";
  return "运行状态未确认";
}

export const ExternalSessionImportDialog: React.FC<ExternalSessionImportDialogProps> = ({ open, onClose }) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const listRequestRef = useRef(0);
  const previewRequestRef = useRef(0);
  const selectedSourceRef = useRef("");
  const { workspaces, activeWorkspace, importExternalSession } = useWorkbench();
  const [harnessId, setHarnessId] = useState<ExternalSessionHarness>("claude-code");
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [sessions, setSessions] = useState<ExternalSessionSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ExternalSessionPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [selectedSourceKey, setSelectedSourceKey] = useState("");
  const [mode, setMode] = useState<"history" | "resume">("history");
  const [workspaceId, setWorkspaceId] = useState("");
  const [createWorkspace, setCreateWorkspace] = useState(false);
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open) {
      listRequestRef.current++;
      previewRequestRef.current++;
      selectedSourceRef.current = "";
      setSelectedSourceKey("");
      if (dialog?.open) dialog.close();
      setSessions([]);
      setNextCursor(undefined);
      setPreview(null);
      setNotice(null);
      setError(null);
      setLoading(false);
      setPreviewLoading(false);
      return;
    }
    listRequestRef.current++;
    previewRequestRef.current++;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
  }, [open]);

  const loadList = useCallback(async (append: boolean, targetHarness = harnessId, targetQuery = appliedQuery) => {
    const requestId = ++listRequestRef.current;
    const requestCursor = append ? nextCursor : undefined;
    setLoading(true);
    setError(null);
    try {
      const result = await apiClient.listExternalSessions({
        harnessId: targetHarness,
        ...(targetQuery.trim() ? { q: targetQuery.trim() } : {}),
        ...(requestCursor ? { cursor: requestCursor } : {}),
        limit: 30
      });
      if (requestId !== listRequestRef.current) return;
      setSessions((previous) => append ? [...previous, ...result.sessions] : result.sessions);
      setNextCursor(result.nextCursor);
    } catch (cause) {
      if (requestId !== listRequestRef.current) return;
      setError(cause instanceof Error ? cause.message : "读取本机会话失败");
      if (!append) {
        setSessions([]);
        setNextCursor(undefined);
      }
    } finally {
      if (requestId === listRequestRef.current) setLoading(false);
    }
  }, [appliedQuery, harnessId, nextCursor]);

  useEffect(() => {
    if (!open) return;
    setHarnessId("claude-code");
    setQuery("");
    setAppliedQuery("");
    setSessions([]);
    setNextCursor(undefined);
    setPreview(null);
    setSelectedSourceKey("");
    selectedSourceRef.current = "";
    setNotice(null);
    setError(null);
    setMode("history");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    void loadList(false, harnessId, appliedQuery);
    // 切换引擎或提交搜索时重置来源列表；loadList 的游标只在追加时使用。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, harnessId, appliedQuery]);

  const chooseHarness = (next: ExternalSessionHarness) => {
    if (next === harnessId) return;
    listRequestRef.current++;
    previewRequestRef.current++;
    selectedSourceRef.current = "";
    setSelectedSourceKey("");
    setHarnessId(next);
    setSessions([]);
    setNextCursor(undefined);
    setPreview(null);
    setNotice(null);
    setError(null);
    setLoading(false);
    setPreviewLoading(false);
  };

  const openPreview = async (session: ExternalSessionSummary) => {
    const requestId = ++previewRequestRef.current;
    const sourceKey = externalSessionSourceKey(session);
    selectedSourceRef.current = sourceKey;
    setSelectedSourceKey(sourceKey);
    setPreview(null);
    setPreviewLoading(true);
    setError(null);
    setNotice(null);
    try {
      const next = await apiClient.previewExternalSession({
        harnessId: session.harnessId,
        profileKey: session.profileKey,
        externalId: session.externalId,
        limit: 30
      });
      if (requestId !== previewRequestRef.current || selectedSourceRef.current !== sourceKey) return;
      setPreview(next);
      setMode("history");
      const matched = next.matchedWorkspaceId ||
        workspaces.find((workspace) => workspace.id === activeWorkspace?.id)?.id ||
        workspaces[0]?.id || "";
      setWorkspaceId(matched);
      setCreateWorkspace(Boolean(next.cwdAvailable && !next.matchedWorkspaceId));
    } catch (cause) {
      if (requestId !== previewRequestRef.current || selectedSourceRef.current !== sourceKey) return;
      setError(cause instanceof Error ? cause.message : "预览来源会话失败");
    } finally {
      if (requestId === previewRequestRef.current && selectedSourceRef.current === sourceKey) {
        setPreviewLoading(false);
      }
    }
  };

  const loadMorePreview = async () => {
    if (!preview?.nextCursor) return;
    const requestId = ++previewRequestRef.current;
    setPreviewLoading(true);
    setError(null);
    try {
      const next = await apiClient.previewExternalSession({
        harnessId: preview.harnessId,
        profileKey: preview.profileKey,
        externalId: preview.externalId,
        cursor: preview.nextCursor,
        limit: 30
      });
      if (requestId !== previewRequestRef.current) return;
      if (next.sourceRevision !== preview.sourceRevision) {
        throw new Error("来源会话在预览期间发生变化，请重新选择该会话查看最新历史");
      }
      setPreview({ ...next, messages: [...preview.messages, ...next.messages] });
    } catch (cause) {
      if (requestId !== previewRequestRef.current) return;
      setError(cause instanceof Error ? cause.message : "继续读取历史失败");
    } finally {
      if (requestId === previewRequestRef.current) setPreviewLoading(false);
    }
  };

  const submitImport = async () => {
    if (!preview || importing || !externalImportPreviewCurrent(selectedSourceKey, preview, previewLoading)) return;
    if (mode === "resume" && !preview.canResume) return;
    const selection = effectiveExternalImportWorkspace(mode, preview, { workspaceId, createWorkspace });
    const effectiveWorkspaceId = selection.workspaceId;
    const effectiveCreateWorkspace = selection.createWorkspace;
    if (!effectiveCreateWorkspace && !effectiveWorkspaceId) {
      setError("请选择要复用或登记的工作区");
      return;
    }
    setImporting(true);
    setError(null);
    try {
      const result = await importExternalSession({
        harnessId: preview.harnessId,
        profileKey: preview.profileKey,
        externalId: preview.externalId,
        mode,
        ...(effectiveCreateWorkspace ? { createWorkspace: true } : { workspaceId: effectiveWorkspaceId })
      });
      if (!result) return;
      setNotice(result.truncated
        ? "已导入当前可读取范围；再次选择同一会话可继续导入后续历史。"
        : result.resumeBound
          ? "历史已导入并绑定原线程；请确认原 CLI 已关闭后再发送消息。"
          : "历史已导入，不会启动模型或重放工具。");
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导入会话失败");
    } finally {
      setImporting(false);
    }
  };

  const matched = Boolean(preview?.matchedWorkspaceId);
  const resumeDisabled = !preview?.canResume;
  const workspaceSelection = effectiveExternalImportWorkspace(mode, preview, { workspaceId, createWorkspace });
  const effectiveWorkspaceId = workspaceSelection.workspaceId;
  const effectiveCreateWorkspace = workspaceSelection.createWorkspace;

  return (
    <dialog
      ref={dialogRef}
      className="external-import-dialog"
      aria-label="导入 Agent 会话"
      onCancel={(event) => {
        event.preventDefault();
        if (!importing) onClose();
      }}
    >
      <div className="external-import-shell">
        <header className="external-import-header">
          <div>
            <strong><History size={18} /> 导入 Agent 会话</strong>
            <p>只读取本机可见文字历史。导入和继续原线程分开处理，不会启动模型或重放工具。</p>
          </div>
          <button type="button" className="icon-btn" aria-label="关闭导入会话窗口" disabled={importing} onClick={onClose}>
            <X size={17} />
          </button>
        </header>

        <div className="external-import-tabs" onKeyDown={focusAdjacentButton} role="tablist" aria-label="选择外部 Agent">
          {harnessTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={harnessId === tab.id} tabIndex={harnessId === tab.id ? 0 : -1}
              className={harnessId === tab.id ? "active" : ""}
              title={tab.hint}
              onClick={() => chooseHarness(tab.id)}
            >
              <Bot size={15} /> {tab.label}
            </button>
          ))}
        </div>

        <form
          className="external-import-search"
          onSubmit={(event) => {
            event.preventDefault();
            previewRequestRef.current++;
            selectedSourceRef.current = "";
            setSelectedSourceKey("");
            setPreviewLoading(false);
            setPreview(null);
            setAppliedQuery(query.trim());
          }}
        >
          <Search size={15} />
          <input
            type="search"
            value={query}
            maxLength={512}
            placeholder="搜索标题、目录或分支"
            aria-label="搜索本机 Agent 会话"
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="submit" className="btn btn-subtle">搜索</button>
          <button
            type="button"
            className="btn btn-subtle"
            title="重新读取当前来源"
            disabled={loading}
            onClick={() => void loadList(false, harnessId, appliedQuery)}
          >
            <RefreshCw size={14} /> 刷新
          </button>
        </form>

        {error && <div className="external-import-error" role="alert"><CircleAlert size={15} /> {error}</div>}
        {notice && <div className="external-import-notice" role="status"><Check size={15} /> {notice}</div>}

        <div className="external-import-body">
          <section className="external-session-list" aria-label="可导入会话">
            {loading && !sessions.length ? (
              <div className="external-import-empty"><LoaderCircle className="spin" size={17} /> 正在读取本机会话…</div>
            ) : !sessions.length ? (
              <div className="external-import-empty">
                <FolderOpen size={22} />
                <span>当前来源没有找到可见会话</span>
                <small>{harnessTabs.find((tab) => tab.id === harnessId)?.hint}</small>
              </div>
            ) : sessions.map((session) => (
              <button
                key={`${session.profileKey}:${session.externalId}`}
                type="button"
                className={`external-session-row ${
                  selectedSourceKey === externalSessionSourceKey(session) ? "active" : ""
                }`}
                onClick={() => void openPreview(session)}
              >
                <div className="external-session-title">
                  <strong>{session.title}</strong>
                  {session.importedSessionId && <span className="tag-chip">已导入</span>}
                  {session.active === true && <span className="tag-chip warn">运行中</span>}
                </div>
                <div className="external-session-meta">
                  <span><Clock3 size={12} /> {formatTime(session.updatedAt)}</span>
                  {session.branch && <span>{session.branch}</span>}
                  {session.model && <span>{session.model}</span>}
                </div>
                <code title={session.cwd}>{session.cwd || "原目录未知"}</code>
              </button>
            ))}
            {nextCursor && (
              <button
                type="button"
                className="btn btn-subtle external-load-more"
                disabled={loading}
                onClick={() => void loadList(true, harnessId, appliedQuery)}
              >
                {loading ? "读取中…" : "加载更多会话"}
              </button>
            )}
          </section>

          <section className="external-session-preview" aria-label="会话预览与导入选项">
            {previewLoading && !preview ? (
              <div className="external-import-empty"><LoaderCircle className="spin" size={17} /> 正在读取预览…</div>
            ) : !preview ? (
              <div className="external-import-empty">
                <History size={24} />
                <span>从左侧选择一个会话</span>
                <small>先预览可见历史，再决定只导入或继续原线程。</small>
              </div>
            ) : (
              <>
                <div className="external-preview-head">
                  <div>
                    <strong>{preview.title}</strong>
                    <span>{preview.profileLabel} · {activeLabel(preview.active)}</span>
                  </div>
                  {preview.importedSessionId && <span className="tag-chip">已导入</span>}
                </div>
                <dl className="external-preview-facts">
                  <div><dt>原目录</dt><dd><code>{preview.cwd || "不可用"}</code></dd></div>
                  {preview.branch && <div><dt>分支</dt><dd>{preview.branch}</dd></div>}
                  {preview.model && <div><dt>模型</dt><dd>{preview.model}</dd></div>}
                  <div><dt>来源</dt><dd>{preview.harnessId === "claude-code" ? "Claude Code" : "Codex"} · {preview.externalId}</dd></div>
                </dl>

                <div className="external-preview-messages" tabIndex={0} aria-label="导入消息预览">
                  {preview.messages.length ? preview.messages.map((message) => (
                    <article key={message.id} className={`external-preview-message ${message.role}`}>
                      <span>{message.role === "user" ? "用户" : "Agent"}</span>
                      <p>{message.content}</p>
                    </article>
                  )) : <div className="external-import-empty">没有可导入的文字消息</div>}
                  {preview.nextCursor && (
                    <button type="button" className="btn btn-subtle" disabled={previewLoading} onClick={() => void loadMorePreview()}>
                      {previewLoading ? "读取中…" : "加载更多消息"}
                    </button>
                  )}
                </div>

                {preview.warnings.length > 0 && (
                  <div className="external-preview-warnings" role="note">
                    <ShieldAlert size={15} />
                    <ul>{preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
                  </div>
                )}

                <fieldset className="external-import-mode">
                  <legend>导入方式</legend>
                  <label className={mode === "history" ? "selected" : ""}>
                    <input type="radio" name="import-mode" checked={mode === "history"} onChange={() => setMode("history")} />
                    <span><strong>仅导入历史</strong><small>不绑定原线程，后续由你选择 Agent 或从历史交接。</small></span>
                  </label>
                  <label className={`${mode === "resume" ? "selected" : ""} ${resumeDisabled ? "disabled" : ""}`}>
                    <input
                      type="radio"
                      name="import-mode"
                      disabled={resumeDisabled}
                      checked={mode === "resume"}
                      onChange={() => setMode("resume")}
                    />
                    <span>
                      <strong>继续原会话</strong>
                      <small>{resumeDisabled ? preview.resumeReason || "当前来源无法续接" : "保留原会话 ID；发送时再次核对源会话，不会重发旧历史。"}</small>
                    </span>
                  </label>
                </fieldset>

                <div className="external-import-workspace">
                  <label>
                    <span>导入到工作区</span>
                    <Select
                      value={effectiveWorkspaceId}
                      disabled={effectiveCreateWorkspace || (mode === "resume" && matched)}
                      onChange={(event) => setWorkspaceId(event.target.value)}
                    >
                      <Select.Option value="">请选择工作区</Select.Option>
                      {workspaces.map((workspace) => (
                        <Select.Option key={workspace.id} value={workspace.id}>
                          {workspace.name}{workspace.rootPath ? ` · ${workspace.rootPath}` : ""}
                        </Select.Option>
                      ))}
                    </Select>
                  </label>
                  {preview.cwdAvailable && !matched && (
                    <label className="external-import-check">
                      <input
                        type="checkbox"
                        checked={effectiveCreateWorkspace}
                        onChange={(event) => setCreateWorkspace(event.target.checked)}
                      />
                      <span>把原目录登记为工作区（不创建目录、不复制仓库、不检出分支）</span>
                    </label>
                  )}
                  {matched && <p>将复用与真实 cwd 精确匹配的现有工作区。</p>}
                  {!preview.cwdAvailable && <p>原目录不可用，只能选择现有工作区进行只读历史导入。</p>}
                </div>
              </>
            )}
          </section>
        </div>

        <footer className="external-import-footer">
          <span>导入期间不调用模型，不继承原 CLI 权限或审批。</span>
          <div>
            <button type="button" className="btn btn-subtle" disabled={importing} onClick={onClose}>取消</button>
            <button
              type="button"
              className="btn btn-accent"
              disabled={!externalImportPreviewCurrent(selectedSourceKey, preview, previewLoading) ||
                importing || (mode === "resume" && resumeDisabled)}
              onClick={() => void submitImport()}
            >
              {importing
                ? <><LoaderCircle className="spin" size={14} /> 导入中…</>
                : mode === "resume"
                  ? preview?.importedSessionId ? "同步历史并恢复续接" : "导入并继续原会话"
                  : "仅导入历史"}
            </button>
          </div>
        </footer>
      </div>
    </dialog>
  );
};
