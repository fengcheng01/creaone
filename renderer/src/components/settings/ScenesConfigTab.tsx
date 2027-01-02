/**
 * 设置中心「场景与行为」Tab
 * 用于管理内置与自定义工作场景
 */

import { Select } from "../ui/Select";
import React, { useState } from "react";
import { BUILTIN_SCENES, type RightTabType, type SceneConfig } from "../../types/contract";
import { useWorkbench } from "../../stores/workbench";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { ConfirmDialog } from "../ConfirmDialog";
import { diffSceneTemplate } from "../../utils/sceneTemplateDiff";

const RIGHT_TAB_OPTIONS: Array<{ value: RightTabType; label: string }> = [
  { value: "diff", label: "代码与 Diff" },
  { value: "files", label: "会话产物" },
  { value: "table", label: "表格与图表" },
  { value: "review", label: "评审清单" },
  { value: "browser", label: "工作浏览器" }
];

export const ScenesConfigTab: React.FC = () => {
  const {
    scenes,
    sessions,
    activeScene,
    createCustomScene,
    updateSceneConfig,
    deleteCustomScene,
    switchScene
  } = useWorkbench();

  // 1. 新增自定义场景表单状态
  const [createOpen, setCreateOpen] = useState(false);
  const [newId, setNewId] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [newShortLabel, setNewShortLabel] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [newToolsBadge, setNewToolsBadge] = useState("");
  const [newRightTab, setNewRightTab] = useState<RightTabType>("diff");
  const [newInstruction, setNewInstruction] = useState("");
  const [creating, setCreating] = useState(false);

  // 2. 正在编辑的场景状态
  const [editingSceneId, setEditingSceneId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editShortLabel, setEditShortLabel] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editToolsBadge, setEditToolsBadge] = useState("");
  const [editRightTab, setEditRightTab] = useState<RightTabType>("diff");
  const [editInstruction, setEditInstruction] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [resetSceneTarget, setResetSceneTarget] = useState<SceneConfig | null>(null);
  const [resettingScene, setResettingScene] = useState(false);

  // 3. 删除自定义场景二次确认状态
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const editingScene = scenes.find(scene => scene.id === editingSceneId);
  const createDirty = createOpen && Boolean(
    newId.trim() || newLabel.trim() || newShortLabel.trim() || newDescription.trim() ||
    newToolsBadge.trim() || newInstruction.trim()
  );
  const editDirty = Boolean(editingScene) && (
    editLabel !== editingScene?.label || editShortLabel !== editingScene?.shortLabel ||
    editDescription !== editingScene?.description || editToolsBadge !== editingScene?.toolsBadge ||
    editRightTab !== editingScene?.defaultRightTab || editInstruction !== editingScene?.instruction
  );
  const confirmCreateLeave = useUnsavedChangesGuard(createDirty, "场景模板", "settings");
  const confirmEditLeave = useUnsavedChangesGuard(editDirty, "场景模板", "settings");

  const resetCreateForm = () => {
    setNewId("");
    setNewLabel("");
    setNewShortLabel("");
    setNewDescription("");
    setNewToolsBadge("");
    setNewRightTab("diff");
    setNewInstruction("");
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLabel.trim() || !newInstruction.trim()) return;
    setCreating(true);
    try {
      const created = await createCustomScene({
        ...(newId.trim() ? { id: newId.trim() } : {}),
        label: newLabel.trim(),
        shortLabel: newShortLabel.trim() || newLabel.trim().slice(0, 6),
        description: newDescription.trim(),
        toolsBadge: newToolsBadge.trim(),
        instruction: newInstruction.trim(),
        defaultRightTab: newRightTab
      });
      if (created) {
        resetCreateForm();
        setCreateOpen(false);
      }
    } finally {
      setCreating(false);
    }
  };

  const startEditScene = (sc: SceneConfig) => {
    setEditingSceneId(sc.id);
    setEditLabel(sc.label);
    setEditShortLabel(sc.shortLabel);
    setEditDescription(sc.description);
    setEditToolsBadge(sc.toolsBadge);
    setEditRightTab(sc.defaultRightTab);
    setEditInstruction(sc.instruction);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSceneId || !editLabel.trim() || !editInstruction.trim()) return;
    setSavingEdit(true);
    try {
      const updated = await updateSceneConfig(editingSceneId, {
        label: editLabel.trim(),
        shortLabel: editShortLabel.trim() || editLabel.trim().slice(0, 6),
        description: editDescription.trim(),
        toolsBadge: editToolsBadge.trim(),
        defaultRightTab: editRightTab,
        instruction: editInstruction.trim()
      });
      if (updated) {
        setEditingSceneId(null);
      }
    } finally {
      setSavingEdit(false);
    }
  };

  const resetBuiltinScene = async () => {
    if (!resetSceneTarget || resettingScene) return;
    const defaults = BUILTIN_SCENES.find(scene => scene.id === resetSceneTarget.id);
    if (!defaults) return;
    setResettingScene(true);
    try {
      const updated = await updateSceneConfig(resetSceneTarget.id, {
        label: defaults.label,
        shortLabel: defaults.shortLabel,
        description: defaults.description,
        toolsBadge: defaults.toolsBadge,
        defaultRightTab: defaults.defaultRightTab,
        instruction: defaults.instruction,
      });
      if (updated) setResetSceneTarget(null);
    } finally {
      setResettingScene(false);
    }
  };

  return (
    <>
      {/* 1. 工作场景列表头部与新增入口 */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 4 }} data-setting-id="scene-templates">
        <span style={{ fontSize: "var(--ui-font-control)", fontWeight: 600 }}>
          工作场景配置（共 {scenes.length} 个，可在对话输入框底部下拉切换）
        </span>
        <button
          type="button"
          className={`btn ${createOpen ? "btn-subtle" : "btn-accent"}`}
          onClick={() => {
            if (!createOpen) {
              setCreateOpen(true);
              return;
            }
            void confirmCreateLeave().then(confirmed => {
              if (!confirmed) return;
              resetCreateForm();
              setCreateOpen(false);
            });
          }}
        >
          {createOpen ? "收起表单" : "＋ 新增自定义场景"}
        </button>
      </div>

      {/* 新增自定义场景表单 */}
      {createOpen && (
        <form className="ext-card" onSubmit={handleCreateSubmit}>
          <div className="ext-top">
            <strong>新建自定义工作场景</strong>
            <span className="source-tag local">自定义</span>
          </div>
          <div className="form-grid">
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
              <label className="form-field">
                <span className="form-label">场景名称 *</span>
                <input
                  className="form-input"
                  value={newLabel}
                  onChange={(e) => setNewLabel(e.target.value)}
                  placeholder="例如：架构巡检与压测"
                  required
                />
              </label>
              <label className="form-field">
                <span className="form-label">短标签（用于徽章）</span>
                <input
                  className="form-input"
                  value={newShortLabel}
                  onChange={(e) => setNewShortLabel(e.target.value)}
                  placeholder="例如：压测"
                />
              </label>
              <label className="form-field">
                <span className="form-label">默认右侧面板</span>
                <Select
                  className="form-select"
                  value={newRightTab}
                  onChange={(e) => setNewRightTab(e.target.value as RightTabType)}
                >
                  {RIGHT_TAB_OPTIONS.map((opt) => (
                    <Select.Option key={opt.value} value={opt.value}>
                      {opt.label}
                    </Select.Option>
                  ))}
                </Select>
              </label>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 10 }}>
              <label className="form-field">
                <span className="form-label">场景标识 ID（可选）</span>
                <input
                  className="form-input"
                  style={{ fontFamily: "var(--font-mono)" }}
                  value={newId}
                  onChange={(e) => setNewId(e.target.value)}
                  placeholder="留空自动生成，如 perf-audit"
                />
              </label>
              <label className="form-field">
                <span className="form-label">简短说明</span>
                <input
                  className="form-input"
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="下拉菜单展示的场景用途说明"
                />
              </label>
            </div>

            <label className="form-field">
              <span className="form-label">输入区工具能力标签（可选）</span>
              <input
                className="form-input"
                value={newToolsBadge}
                onChange={(e) => setNewToolsBadge(e.target.value)}
                placeholder="例如：按需挂载: 性能分析 · 接口压测脚本 · 报告导出"
              />
            </label>

            <label className="form-field">
              <span className="form-label">系统工作指令（注入模型系统提示词）*</span>
              <textarea
                className="form-textarea"
                value={newInstruction}
                onChange={(e) => setNewInstruction(e.target.value)}
                placeholder="描述该场景下 Agent 的角色、核查步骤与输出风格要求…"
                required
              />
            </label>
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button
              type="button"
              className="btn btn-subtle"
              onClick={() => void confirmCreateLeave().then(confirmed => {
                if (!confirmed) return;
                resetCreateForm();
                setCreateOpen(false);
              })}
            >
              取消
            </button>
            <button type="submit" className="btn btn-accent" disabled={creating}>
              {creating ? "创建中…" : "确认新增场景"}
            </button>
          </div>
        </form>
      )}

      {/* 场景清单（支持内置编辑与自定义增删改） */}
      {scenes.map((sc) => {
        const isEditing = editingSceneId === sc.id;
        const isCurrent = activeScene === sc.id;
        const builtinDefault = sc.isBuiltin ? BUILTIN_SCENES.find(scene => scene.id === sc.id) : undefined;
        const changedFields = builtinDefault ? diffSceneTemplate(sc, builtinDefault) : [];
        return (
          <div key={sc.id} className="ext-card">
            {isEditing ? (
              <form onSubmit={handleSaveEdit} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="ext-top">
                  <strong>
                    编辑场景：{sc.label}{" "}
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
                      ({sc.id})
                    </span>
                  </strong>
                  <span className={`source-tag ${sc.isBuiltin ? "builtin" : "local"}`}>
                    {sc.isBuiltin ? "内置" : "自定义"}
                  </span>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 10 }}>
                  <label className="form-field">
                    <span className="form-label">场景名称 *</span>
                    <input
                      className="form-input"
                      value={editLabel}
                      onChange={(e) => setEditLabel(e.target.value)}
                      required
                    />
                  </label>
                  <label className="form-field">
                    <span className="form-label">短标签</span>
                    <input
                      className="form-input"
                      value={editShortLabel}
                      onChange={(e) => setEditShortLabel(e.target.value)}
                    />
                  </label>
                  <label className="form-field">
                    <span className="form-label">默认右侧面板</span>
                    <Select
                      className="form-select"
                      value={editRightTab}
                      onChange={(e) => setEditRightTab(e.target.value as RightTabType)}
                    >
                      {RIGHT_TAB_OPTIONS.map((opt) => (
                        <Select.Option key={opt.value} value={opt.value}>
                          {opt.label}
                        </Select.Option>
                      ))}
                    </Select>
                  </label>
                </div>
                <label className="form-field">
                  <span className="form-label">简短说明</span>
                  <input
                    className="form-input"
                    value={editDescription}
                    onChange={(e) => setEditDescription(e.target.value)}
                  />
                </label>
                <label className="form-field">
                  <span className="form-label">工具能力标签</span>
                  <input
                    className="form-input"
                    value={editToolsBadge}
                    onChange={(e) => setEditToolsBadge(e.target.value)}
                  />
                </label>
                <label className="form-field">
                  <span className="form-label">系统工作指令 *</span>
                  <textarea
                    className="form-textarea"
                    value={editInstruction}
                    onChange={(e) => setEditInstruction(e.target.value)}
                    required
                  />
                </label>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button type="button" className="btn btn-subtle" onClick={() => void confirmEditLeave().then(confirmed => {
                    if (confirmed) setEditingSceneId(null);
                  })}>
                    取消
                  </button>
                  <button type="submit" className="btn btn-accent" disabled={savingEdit}>
                    {savingEdit ? "保存中…" : "保存修改"}
                  </button>
                </div>
              </form>
            ) : (
              <>
                <div className="ext-top">
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong>{sc.label}</strong>
                    <span className="scene-chip">{sc.shortLabel}</span>
                    <span className={`source-tag ${sc.isBuiltin ? "builtin" : "local"}`}>
                      {sc.isBuiltin ? "内置" : "自定义"}
                    </span>
                    <span className="source-tag">
                      默认右栏：{RIGHT_TAB_OPTIONS.find((r) => r.value === sc.defaultRightTab)?.label ?? sc.defaultRightTab}
                    </span>
                    {isCurrent && <span className="risk-pill ok">当前使用中</span>}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    {!isCurrent && (
                      <button
                        type="button"
                        className="btn btn-subtle"
                        style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                        onClick={() => void switchScene(sc.id)}
                      >
                        设为当前
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-subtle"
                      style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                      onClick={() => startEditScene(sc)}
                    >
                      编辑
                    </button>
                    {builtinDefault && changedFields.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-subtle"
                        style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                        onClick={() => setResetSceneTarget(sc)}
                      >
                        恢复内置模板
                      </button>
                    )}
                    {!sc.isBuiltin &&
                      (confirmDeleteId === sc.id ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <span style={{ fontSize: "var(--ui-font-xs)", color: "var(--red)" }}>
                            {(() => {
                              const cnt = sessions.filter((s) => s.scene === sc.id).length;
                              return cnt > 0
                                ? `确认删除？（${cnt} 个会话将回退到编码）`
                                : "确认删除该场景？";
                            })()}
                          </span>
                          <button
                            type="button"
                            className="btn btn-danger"
                            style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                            disabled={deletingId === sc.id}
                            onClick={() => {
                              setDeletingId(sc.id);
                              void deleteCustomScene(sc.id).finally(() => {
                                setDeletingId(null);
                                setConfirmDeleteId(null);
                              });
                            }}
                          >
                            {deletingId === sc.id ? "删除中…" : "确认删除"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-subtle"
                            style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                            disabled={deletingId === sc.id}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-danger"
                          style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                          onClick={() => setConfirmDeleteId(sc.id)}
                        >
                          删除
                        </button>
                      ))}
                  </div>
                </div>
                {sc.description && (
                  <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)" }}>{sc.description}</div>
                )}
                <div className="scene-instruction-preview">指令：{sc.instruction}</div>
              </>
            )}
          </div>
        );
      })}

      {resetSceneTarget && (() => {
        const defaults = BUILTIN_SCENES.find(scene => scene.id === resetSceneTarget.id);
        if (!defaults) return null;
        const changes = diffSceneTemplate(resetSceneTarget, defaults);
        return (
          <ConfirmDialog
            title={`恢复内置模板「${defaults.label}」？`}
            description="以下差异会恢复为随应用版本提供的内置内容，当前自定义文案将被替换。"
            detail={(
              <div className="scene-reset-diff">
                {changes.map(change => (
                  <section key={change.field}>
                    <strong>{change.label}</strong>
                    <p><del>{change.current || "（空）"}</del></p>
                    <p><ins>{change.next}</ins></p>
                  </section>
                ))}
              </div>
            )}
            confirmLabel="确认恢复内置内容"
            cancelLabel="保留当前模板"
            tone="danger"
            busy={resettingScene}
            onConfirm={() => void resetBuiltinScene()}
            onCancel={() => setResetSceneTarget(null)}
          />
        );
      })()}
    </>
  );
};
