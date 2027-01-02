/**
 * 设置中心 Tab 5：两级记忆管理面板
 * 支持个人全局记忆与当前工作空间项目记忆的查看、新增、编辑、常驻、停用与删除
 */

import { Select } from "../ui/Select";
import React, { useRef, useState } from "react";
import type { MemoryItem } from "../../types/contract";
import { useWorkbench } from "../../stores/workbench";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { confirmAction } from "../../utils/appDialog";

const smallButtonStyle: React.CSSProperties = { padding: "2px 8px", fontSize: "var(--ui-font-xs)" };

export const MemoryTab: React.FC = () => {
  const { activeWorkspace, memories, createMemory, updateMemory, deleteMemory, pushToast } = useWorkbench();

  const [memoryFormOpen, setMemoryFormOpen] = useState(false);
  const [memScope, setMemScope] = useState<"user" | "project">("user");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memPinned, setMemPinned] = useState(false);
  const [savingMem, setSavingMem] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [busyMemoryId, setBusyMemoryId] = useState<string | null>(null);
  const createBaselineRef = useRef<{ title: string; content: string; scope: "user" | "project"; pinned: boolean }>({
    title: "", content: "", scope: "user", pinned: false,
  });
  const editBaselineRef = useRef({ title: "", content: "" });
  const createDirty = memoryFormOpen && (
    memTitle !== createBaselineRef.current.title ||
    memContent !== createBaselineRef.current.content ||
    memScope !== createBaselineRef.current.scope ||
    memPinned !== createBaselineRef.current.pinned
  );
  const editDirty = Boolean(editingId) && (
    editTitle !== editBaselineRef.current.title ||
    editContent !== editBaselineRef.current.content
  );
  const confirmCreateLeave = useUnsavedChangesGuard(createDirty, "记忆条目", "settings");
  const confirmEditLeave = useUnsavedChangesGuard(editDirty, "记忆条目", "settings");

  const openCreateForm = () => {
    setMemScope("user");
    setMemTitle("");
    setMemContent("");
    setMemPinned(false);
    createBaselineRef.current = { title: "", content: "", scope: "user", pinned: false };
    setMemoryFormOpen(true);
  };

  const handleCreateMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memTitle.trim() || !memContent.trim()) {
      pushToast("请填写记忆标题与具体内容", "error");
      return;
    }
    if (memScope === "project" && !activeWorkspace) {
      pushToast("当前无激活工作空间，无法创建项目级记忆", "error");
      return;
    }
    setSavingMem(true);
    try {
      const ok = await createMemory({
        scope: memScope,
        workspaceId: memScope === "project" ? activeWorkspace?.id : undefined,
        title: memTitle.trim(),
        content: memContent.trim(),
        pinned: memPinned
      });
      if (ok) {
        setMemoryFormOpen(false);
        setMemTitle("");
        setMemContent("");
        setMemPinned(false);
      }
    } finally {
      setSavingMem(false);
    }
  };

  const startEdit = (memory: MemoryItem) => {
    editBaselineRef.current = { title: memory.title, content: memory.content };
    setEditingId(memory.id);
    setEditTitle(memory.title);
    setEditContent(memory.content);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingId || savingEdit) return;
    if (!editTitle.trim() || !editContent.trim()) {
      pushToast("请填写记忆标题与具体内容", "error");
      return;
    }
    setSavingEdit(true);
    try {
      if (await updateMemory(editingId, { title: editTitle.trim(), content: editContent.trim() })) {
        setEditingId(null);
        pushToast("记忆内容已更新");
      }
    } finally {
      setSavingEdit(false);
    }
  };

  /** 切换常驻或启停；停用后保留条目但不再注入上下文 */
  const handleToggle = async (memory: MemoryItem, field: "enabled" | "pinned") => {
    if (busyMemoryId) return;
    setBusyMemoryId(memory.id);
    try {
      if (!(await updateMemory(memory.id, { [field]: !memory[field] }))) return;
      if (field === "enabled") {
        pushToast(memory.enabled ? "已停用该记忆，新轮次不再注入" : "已重新启用该记忆");
      } else {
        pushToast(memory.pinned ? "已取消常驻，按最近更新排序注入" : "已设为常驻记忆，将优先注入");
      }
    } finally {
      setBusyMemoryId(null);
    }
  };

  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }} data-setting-id="memory">
        <span style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>
          个人记忆跨空间自动注入；项目记忆仅在当前工作空间（
          <code>{activeWorkspace?.name ?? "未选"}</code>）生效。常驻记忆优先注入，停用的记忆保留但不再注入。
        </span>
        <button type="button" className="btn btn-accent" onClick={openCreateForm}>
          + 新增记忆
        </button>
      </div>

      {memoryFormOpen && (
        <form className="ext-card" onSubmit={handleCreateMemory} style={{ borderColor: "var(--accent)" }}>
          <div className="ext-top">
            <strong>新增记忆条目</strong>
            <button type="button" className="icon-btn" onClick={() => void confirmCreateLeave().then(confirmed => {
              if (confirmed) setMemoryFormOpen(false);
            })}>
              取消
            </button>
          </div>
          <div className="form-grid">
            <div style={{ display: "grid", gridTemplateColumns: "180px 1fr", gap: 8 }}>
              <label className="form-field">
                <span className="form-label">作用域</span>
                <Select
                  className="form-select"
                  value={memScope}
                  onChange={(e) => setMemScope(e.target.value as "user" | "project")}
                >
                  <Select.Option value="user">个人全局记忆</Select.Option>
                  <Select.Option value="project" disabled={!activeWorkspace}>
                    项目记忆 ({activeWorkspace?.name ?? "无可用空间"})
                  </Select.Option>
                </Select>
              </label>
              <label className="form-field">
                <span className="form-label">记忆标题</span>
                <input
                  className="form-input"
                  value={memTitle}
                  onChange={(e) => setMemTitle(e.target.value)}
                  placeholder="例如：代码提交与单测规范"
                  required
                />
              </label>
            </div>
            <label className="form-field">
              <span className="form-label">记忆内容</span>
              <textarea
                className="form-textarea"
                style={{ fontFamily: "var(--font-sans)", minHeight: 72 }}
                value={memContent}
                onChange={(e) => setMemContent(e.target.value)}
                placeholder="例如：修改接口后务必跑一遍 npm test 并附带简要回归范围说明。"
                required
              />
            </label>
            <label className="about-checkbox-row">
              <input
                type="checkbox"
                checked={memPinned}
                onChange={(e) => setMemPinned(e.target.checked)}
                style={{ accentColor: "var(--accent)" }}
              />
              <span>常驻记忆：作为核心约定优先注入，不受更新时间排序影响</span>
            </label>
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button type="submit" className="btn btn-accent" disabled={savingMem}>
              {savingMem ? "保存中…" : "写入记忆"}
            </button>
          </div>
        </form>
      )}

      {memories.length === 0 ? (
        <div className="phase-placeholder">
          暂无已保存记忆。添加个人工作偏好或项目构建约定后，Agent 将在后续新会话中自动注入。
        </div>
      ) : (
        memories.map((mem) => {
          const editing = editingId === mem.id;
          const busy = busyMemoryId === mem.id;
          const editFormId = `memory-edit-form-${mem.id}`;
          return (
            <div key={mem.id} className="ext-card" style={mem.enabled ? undefined : { opacity: 0.62 }}>
              <div className="ext-top">
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <span className={`source-tag ${mem.scope === "user" ? "builtin" : "team"}`}>
                    {mem.scope === "user" ? "个人记忆" : "项目记忆"}
                  </span>
                  {mem.pinned && <span className="source-tag">常驻</span>}
                  {!mem.enabled && <span className="source-tag">已停用</span>}
                  {editing ? (
                    <input
                      className="form-input"
                      style={{ maxWidth: 360 }}
                      form={editFormId}
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      aria-label="记忆标题"
                      required
                    />
                  ) : (
                    <strong>{mem.title}</strong>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {editing ? (
                    <>
                      {/* 互异 key 阻止 React 复用「编辑」按钮 DOM 节点，避免点击进入编辑时原地变成 submit 并立即触发默认提交 */}
                      <button
                        key="save-edit"
                        type="submit"
                        form={editFormId}
                        className="btn btn-accent"
                        style={smallButtonStyle}
                        disabled={savingEdit}
                      >
                        {savingEdit ? "保存中…" : "保存"}
                      </button>
                      <button
                        key="cancel-edit"
                        type="button"
                        className="btn btn-subtle"
                        style={smallButtonStyle}
                        disabled={savingEdit}
                        onClick={() => void confirmEditLeave().then(confirmed => {
                          if (confirmed) setEditingId(null);
                        })}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        key="start-edit"
                        type="button"
                        className="btn btn-subtle"
                        style={smallButtonStyle}
                        onClick={() => startEdit(mem)}
                      >
                        编辑
                      </button>
                      <button
                        key="toggle-pinned"
                        type="button"
                        className="btn btn-subtle"
                        style={smallButtonStyle}
                        disabled={busy}
                        onClick={() => void handleToggle(mem, "pinned")}
                      >
                        {mem.pinned ? "取消常驻" : "设为常驻"}
                      </button>
                      <button
                        key="toggle-enabled"
                        type="button"
                        className="btn btn-subtle"
                        style={smallButtonStyle}
                        disabled={busy}
                        onClick={() => void handleToggle(mem, "enabled")}
                      >
                        {mem.enabled ? "停用" : "启用"}
                      </button>
                      <button
                        key="delete-memory"
                        type="button"
                        className="btn btn-subtle"
                        style={smallButtonStyle}
                        onClick={() => void confirmAction({
                          title: `删除记忆「${mem.title}」？`,
                          description: `${mem.scope === "user" ? "个人记忆会用于后续所有符合条件的会话" : "这条项目记忆会用于当前项目后续轮次"}。删除后不再注入上下文，已有历史消息不会改写。`,
                          confirmLabel: "确认删除",
                          cancelLabel: "保留记忆",
                          tone: "danger",
                        }).then(confirmed => { if (confirmed) void deleteMemory(mem.id); })}
                      >
                        删除
                      </button>
                    </>
                  )}
                </div>
              </div>
              {editing ? (
                <form id={editFormId} className="form-grid" onSubmit={handleSaveEdit}>
                  <label className="form-field">
                    <span className="form-label">记忆内容</span>
                    <textarea
                      className="form-textarea"
                      style={{ fontFamily: "var(--font-sans)", minHeight: 96 }}
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      required
                    />
                  </label>
                </form>
              ) : (
                <div style={{ fontSize: "var(--ui-font-control)", color: "var(--text-secondary)", whiteSpace: "pre-wrap" }}>
                  {mem.content}
                </div>
              )}
            </div>
          );
        })
      )}
    </>
  );
};
