/**
 * 设置中心 Tab 1：插件与技能管理面板
 * 支持内置插件启停、扫描本机已安装 SKILL.md、来源筛选、关键词检索及每条 Skill 独立启停控制
 */

import React, { useMemo, useState } from "react";
import {
  isPluginError,
  SCENE_META,
  type SceneType
} from "../../types/contract";
import { computeSkillSourceCounts } from "../../utils/skills";
import { useWorkbench } from "../../stores/workbench";

type SkillSourceFilter = "all" | "builtin" | "discovered" | "local";

const SOURCE_LABELS: Record<string, string> = {
  builtin: "内置",
  team: "团队",
  local: "自定义",
  discovered: "本机已安装",
  project: "项目 Skill"
};

export const PluginsSkillsTab: React.FC = () => {
  const {
    activeWorkspace,
    plugins,
    skills,
    togglePlugin,
    upsertSkill,
    scanSkills,
    toggleSkill,
    updateSkillScene,
    pushToast
  } = useWorkbench();

  // Skill 新建/编辑表单状态
  const [skillFormOpen, setSkillFormOpen] = useState(false);
  const [editingSkillId, setEditingSkillId] = useState<string | undefined>(undefined);
  const [skillName, setSkillName] = useState("");
  const [skillScene, setSkillScene] = useState<SceneType>("coding");
  const [skillContentMd, setSkillContentMd] = useState("");
  const [savingSkill, setSavingSkill] = useState(false);

  // 本机 Skill 扫描、筛选与搜索状态
  const [scanningSkills, setScanningSkills] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>("all");
  const [skillSearch, setSkillSearch] = useState("");

  const pluginMap = useMemo(() => new Map(plugins.map((p) => [p.id, p])), [plugins]);

  /** 按来源统计 Skill 数量 */
  const skillCounts = useMemo(() => computeSkillSourceCounts(skills), [skills]);

  /** 过滤后的 Skill 列表 */
  const filteredSkills = useMemo(() => {
    const q = skillSearch.trim().toLowerCase();
    return skills.filter((sk) => {
      if (sourceFilter === "builtin" && sk.source !== "builtin") return false;
      if (sourceFilter === "discovered" && sk.source !== "discovered" && sk.source !== "project") {
        return false;
      }
      if (sourceFilter === "local" && sk.source !== "local") return false;
      if (!q) return true;
      return (
        sk.name.toLowerCase().includes(q) ||
        (sk.description ?? "").toLowerCase().includes(q) ||
        (sk.installPath ?? "").toLowerCase().includes(q) ||
        sk.contentMd.toLowerCase().includes(q)
      );
    });
  }, [skills, sourceFilter, skillSearch]);

  const openNewSkillForm = () => {
    setEditingSkillId(undefined);
    setSkillName("");
    setSkillScene("coding");
    setSkillContentMd("# 自定义工作法\n\n1. 先梳理现状与边界条件\n2. 给出可验证的修改方案\n");
    setSkillFormOpen(true);
  };

  const openEditSkillForm = (skillId: string) => {
    const found = skills.find((s) => s.id === skillId);
    if (!found) return;
    setEditingSkillId(found.id);
    setSkillName(found.name);
    setSkillScene(found.scene);
    setSkillContentMd(found.contentMd);
    setSkillFormOpen(true);
  };

  const handleSaveSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!skillName.trim() || !skillContentMd.trim()) {
      pushToast("请填写 Skill 名称与 Markdown 内容", "error");
      return;
    }
    setSavingSkill(true);
    try {
      const ok = await upsertSkill({
        id: editingSkillId,
        name: skillName.trim(),
        scene: skillScene,
        contentMd: skillContentMd
      });
      if (ok) {
        setSkillFormOpen(false);
      }
    } finally {
      setSavingSkill(false);
    }
  };

  const handleScanLocalSkills = async () => {
    setScanningSkills(true);
    try {
      const res = await scanSkills(activeWorkspace?.id);
      if (res && res.added > 0) {
        setSourceFilter("discovered");
      }
    } finally {
      setScanningSkills(false);
    }
  };

  return (
    <>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
          新扫描发现的本机 Skill 默认处于未启用状态，请按需打开开关后再在对话「⚡ 选择 Skill」中使用
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={scanningSkills}
            onClick={() => void handleScanLocalSkills()}
          >
            {scanningSkills ? "扫描中…" : "🔍 扫描本机 Skills"}
          </button>
          <button type="button" className="btn btn-accent" onClick={openNewSkillForm}>
            + 新建自定义 Skill
          </button>
        </div>
      </div>

      {skillFormOpen && (
        <form className="ext-card" onSubmit={handleSaveSkill} style={{ borderColor: "var(--accent)" }}>
          <div className="ext-top">
            <strong>{editingSkillId ? "编辑自定义 Skill" : "新建本地自定义 Skill"}</strong>
            <button type="button" className="icon-btn" onClick={() => setSkillFormOpen(false)}>
              取消
            </button>
          </div>
          <div className="form-grid">
            <div style={{ display: "grid", gridTemplateColumns: "1fr 160px", gap: 8 }}>
              <label className="form-field">
                <span className="form-label">Skill 名称</span>
                <input
                  className="form-input"
                  value={skillName}
                  onChange={(e) => setSkillName(e.target.value)}
                  placeholder="例如：代码安全重构检查"
                  required
                />
              </label>
              <label className="form-field">
                <span className="form-label">绑定默认场景</span>
                <select
                  className="form-select"
                  value={skillScene}
                  onChange={(e) => setSkillScene(e.target.value as SceneType)}
                >
                  <option value="coding">编码工作</option>
                  <option value="triage">问题排查</option>
                  <option value="review">需求评审</option>
                  <option value="office">办公文档与数据</option>
                </select>
              </label>
            </div>
            <label className="form-field">
              <span className="form-label">Skill 工作法指令 (Markdown)</span>
              <textarea
                className="form-textarea"
                value={skillContentMd}
                onChange={(e) => setSkillContentMd(e.target.value)}
                required
              />
            </label>
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="submit" className="btn btn-accent" disabled={savingSkill}>
              {savingSkill ? "保存中…" : "保存 Skill"}
            </button>
          </div>
        </form>
      )}

      <div style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-muted)", marginTop: 4 }}>
        已加载插件 ({plugins.length})
      </div>
      {plugins.map((p) => {
        const errored = isPluginError(p);
        return (
          <div key={p.id} className={`ext-card ${errored ? "error" : ""}`}>
            <div className="ext-top">
              <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                <strong>{p.name}</strong>
                <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-muted)" }}>
                  v{p.version}
                </span>
                <span className={`source-tag ${p.source}`}>
                  {SOURCE_LABELS[p.source] ?? p.source}
                </span>
                {!errored && (
                  <span className={`source-tag ${p.enabled ? "builtin" : ""}`}>
                    {p.enabled ? "已启用" : "已停用"}
                  </span>
                )}
              </div>
              {errored ? (
                <span className="risk-pill no">已隔离</span>
              ) : (
                <button
                  type="button"
                  className={`switch ${p.enabled ? "on" : ""}`}
                  aria-label={`切换插件 ${p.name}`}
                  onClick={() => void togglePlugin(p.id, !p.enabled)}
                />
              )}
            </div>
            <div
              style={{
                fontSize: 12,
                color: errored ? "var(--red)" : "var(--text-secondary)"
              }}
            >
              {errored ? p.lastError || "插件加载失败，已被安全隔离" : p.description}
            </div>
          </div>
        );
      })}

      {/* Skills 筛选栏与列表 */}
      <div className="skill-toolbar">
        <div className="filter-pills" role="tablist" aria-label="Skill 来源筛选">
          <button
            type="button"
            className={`filter-pill ${sourceFilter === "all" ? "active" : ""}`}
            onClick={() => setSourceFilter("all")}
          >
            全部 ({skillCounts.all})
          </button>
          <button
            type="button"
            className={`filter-pill ${sourceFilter === "builtin" ? "active" : ""}`}
            onClick={() => setSourceFilter("builtin")}
          >
            内置 ({skillCounts.builtin})
          </button>
          <button
            type="button"
            className={`filter-pill ${sourceFilter === "discovered" ? "active" : ""}`}
            onClick={() => setSourceFilter("discovered")}
          >
            本机已安装 ({skillCounts.discovered})
          </button>
          <button
            type="button"
            className={`filter-pill ${sourceFilter === "local" ? "active" : ""}`}
            onClick={() => setSourceFilter("local")}
          >
            自定义 ({skillCounts.local})
          </button>
        </div>

        <input
          type="text"
          className="form-input skill-search-input"
          value={skillSearch}
          onChange={(e) => setSkillSearch(e.target.value)}
          placeholder="搜索 Skill 名称、简介或路径…"
        />
      </div>

      {filteredSkills.length === 0 ? (
        <div className="phase-placeholder">
          {skills.length === 0
            ? "暂无可用 Skill。可点击上方「🔍 扫描本机 Skills」自动发现本机安装的 SKILL.md，或新建自定义 Skill。"
            : "当前筛选条件下无匹配的 Skill，请尝试切换来源标签或清空搜索词。"}
        </div>
      ) : (
        filteredSkills.map((sk) => {
          const parentPlugin = sk.pluginId ? pluginMap.get(sk.pluginId) : undefined;
          const parentDisabled = Boolean(parentPlugin && (!parentPlugin.enabled || isPluginError(parentPlugin)));
          const previewText = sk.description?.trim() || sk.contentMd.replace(/\s+/g, " ");

          return (
            <div key={sk.id} className={`ext-card ${!sk.enabled ? "muted-card" : ""}`}>
              <div className="ext-top">
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0 }}>
                  <strong>⚡ {sk.name}</strong>
                  <select
                    className="mini-scene-select"
                    value={sk.scene}
                    title="修改默认绑定场景"
                    onChange={(e) => void updateSkillScene(sk.id, e.target.value as SceneType)}
                  >
                    <option value="coding">{SCENE_META.coding.shortLabel}</option>
                    <option value="triage">{SCENE_META.triage.shortLabel}</option>
                    <option value="review">{SCENE_META.review.shortLabel}</option>
                    <option value="office">{SCENE_META.office.shortLabel}</option>
                  </select>
                  <span className={`source-tag ${sk.source}`}>
                    {SOURCE_LABELS[sk.source] ?? sk.source}
                  </span>
                  <span className={`source-tag ${sk.enabled ? "builtin" : ""}`}>
                    {sk.enabled ? "已启用" : "未启用"}
                  </span>
                  {parentDisabled && (
                    <span className="risk-pill no">所属插件已停用</span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                  {sk.source === "local" && (
                    <button
                      type="button"
                      className="btn btn-subtle"
                      style={{ padding: "2px 8px", fontSize: 11 }}
                      onClick={() => openEditSkillForm(sk.id)}
                    >
                      编辑
                    </button>
                  )}
                  <button
                    type="button"
                    className={`switch ${sk.enabled ? "on" : ""}`}
                    aria-label={`切换 Skill ${sk.name} 启用状态`}
                    title={sk.enabled ? "点击停用此 Skill" : "点击在 CreaOne 中启用此 Skill"}
                    onClick={() => void toggleSkill(sk.id, !sk.enabled)}
                  />
                </div>
              </div>

              {sk.installPath && (
                <div className="skill-path-line" title={sk.installPath}>
                  📁 {sk.installPath}
                </div>
              )}

              <div className="skill-desc-line" title={previewText}>
                {previewText}
              </div>
            </div>
          );
        })
      )}
    </>
  );
};
