/**
 * 设置中心 Tab 4：两级记忆管理面板
 * 支持个人全局记忆与当前工作空间项目记忆的查看、新增与删除
 */

import React, { useState } from "react";
import { useWorkbench } from "../../stores/workbench";

export const MemoryTab: React.FC = () => {
  const { activeWorkspace, memories, createMemory, deleteMemory, pushToast } = useWorkbench();

  const [memoryFormOpen, setMemoryFormOpen] = useState(false);
  const [memScope, setMemScope] = useState<"user" | "project">("user");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [savingMem, setSavingMem] = useState(false);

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
        content: memContent.trim()
      });
      if (ok) {
        setMemoryFormOpen(false);
        setMemTitle("");
        setMemContent("");
      }
    } finally {
      setSavingMem(false);
    }
  };

  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
          个人记忆跨空间自动注入；项目记忆仅在当前工作空间（
          <code>{activeWorkspace?.name ?? "未选"}</code>）生效
        </span>
        <button type="button" className="btn btn-accent" onClick={() => setMemoryFormOpen(true)}>
          + 新增记忆
        </button>
      </div>

      {memoryFormOpen && (
        <form className="ext-card" onSubmit={handleCreateMemory} style={{ borderColor: "var(--accent)" }}>
          <div className="ext-top">
            <strong>新增记忆条目</strong>
            <button type="button" className="icon-btn" onClick={() => setMemoryFormOpen(false)}>
              取消
            </button>
          </div>
          <div className="form-grid">
            <div style={{ display: "grid", gridTemplateColumns: "180px 1fr", gap: 8 }}>
              <label className="form-field">
                <span className="form-label">作用域</span>
                <select
                  className="form-select"
                  value={memScope}
                  onChange={(e) => setMemScope(e.target.value as "user" | "project")}
                >
                  <option value="user">个人全局记忆</option>
                  <option value="project" disabled={!activeWorkspace}>
                    项目记忆 ({activeWorkspace?.name ?? "无可用空间"})
                  </option>
                </select>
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
        memories.map((mem) => (
          <div key={mem.id} className="ext-card">
            <div className="ext-top">
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span className={`source-tag ${mem.scope === "user" ? "builtin" : "team"}`}>
                  {mem.scope === "user" ? "个人记忆" : "项目记忆"}
                </span>
                <strong>{mem.title}</strong>
              </div>
              <button
                type="button"
                className="btn btn-subtle"
                style={{ padding: "2px 8px", fontSize: 11 }}
                onClick={() => void deleteMemory(mem.id)}
              >
                删除
              </button>
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-secondary)", whiteSpace: "pre-wrap" }}>
              {mem.content}
            </div>
          </div>
        ))
      )}
    </>
  );
};
