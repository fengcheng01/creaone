import { focusAdjacentButton } from "../../utils/buttonNavigation";
/**
 * 设置中心 Tab 1：插件与技能管理面板
 * 支持内置插件启停、扫描本机已安装 SKILL.md、来源筛选、关键词检索及每条 Skill 独立启停控制
 */

import { Zap } from "lucide-react";
import { Select } from "../ui/Select";
import React, { useMemo, useRef, useState } from "react";
import {
  isPluginError,
  resolveSceneMeta,
  type SceneType
} from "../../types/contract";
import { computeSkillSourceCounts } from "../../utils/skills";
import { useWorkbench } from "../../stores/workbench";
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
import { Switch } from "../ui/Switch";
import { ConfirmDialog } from "../ConfirmDialog";

type SkillSourceFilter = "all" | "builtin" | "discovered" | "local";

const SOURCE_LABELS: Record<string, string> = {
  builtin: "内置",
  team: "团队",
  local: "本地",
  discovered: "本机已安装",
  project: "项目 Skill"
};

/** 将浏览器 File 读取为纯 Base64 字符串（去除 data URL 前缀） */
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error("读取 .zip 文件失败"));
    reader.readAsDataURL(file);
  });
}

export const PluginsSkillsTab: React.FC = () => {
  const {
    activeWorkspace,
    plugins,
    skills,
    scenes,
    togglePlugin,
    installPluginZip,
    reloadPlugins,
    deletePlugin,
    upsertSkill,
    scanSkills,
    toggleSkill,
    updateSkillScene,
    updateSkillAlways,
    pushToast
  } = useWorkbench();

  // .zip 插件安装与热重载状态
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const [installingZip, setInstallingZip] = useState(false);
  const [reloadingPlugins, setReloadingPlugins] = useState(false);
  const [deletingPluginId, setDeletingPluginId] = useState<string | null>(null);
  const [pendingDeletePluginId, setPendingDeletePluginId] = useState<string | null>(null);

  // Skill 新建/编辑表单状态
  const [skillFormOpen, setSkillFormOpen] = useState(false);
  const [editingSkillId, setEditingSkillId] = useState<string | undefined>(undefined);
  const [skillName, setSkillName] = useState("");
  const [skillScene, setSkillScene] = useState<SceneType>("coding");
  const [skillContentMd, setSkillContentMd] = useState("");
  const [savingSkill, setSavingSkill] = useState(false);
  const skillBaselineRef = useRef({ name: "", scene: "coding" as SceneType, contentMd: "" });
  const skillDirty = skillFormOpen && (
    skillName !== skillBaselineRef.current.name ||
    skillScene !== skillBaselineRef.current.scene ||
    skillContentMd !== skillBaselineRef.current.contentMd
  );
  const confirmLeave = useUnsavedChangesGuard(
    skillDirty,
    "自定义 Skill",
    "settings",
  );

  // 本机 Skill 扫描、筛选与搜索状态
  const [scanningSkills, setScanningSkills] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>("all");
  const [skillSearch, setSkillSearch] = useState("");

  const pluginMap = useMemo(() => new Map(plugins.map((p) => [p.id, p])), [plugins]);
  const pendingDeletePlugin = pendingDeletePluginId ? pluginMap.get(pendingDeletePluginId) : undefined;
  const pendingDeleteSkills = pendingDeletePlugin
    ? skills.filter(skill => skill.pluginId === pendingDeletePlugin.id)
    : [];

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
    const nextContent = "# 自定义工作法\n\n1. 先梳理现状与边界条件\n2. 给出可验证的修改方案\n";
    skillBaselineRef.current = { name: "", scene: "coding", contentMd: nextContent };
    setEditingSkillId(undefined);
    setSkillName("");
    setSkillScene("coding");
    setSkillContentMd(nextContent);
    setSkillFormOpen(true);
  };

  const openEditSkillForm = (skillId: string) => {
    const found = skills.find((s) => s.id === skillId);
    if (!found) return;
    skillBaselineRef.current = { name: found.name, scene: found.scene, contentMd: found.contentMd };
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

  /** 上传并安装本地 .zip 插件包 */
  const handlePluginZipSelected = async (file: File | undefined) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".zip")) {
      pushToast("请选择 .zip 格式的插件压缩包", "error");
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      pushToast("插件包大小超过 20 MiB 上限，请精简后重试", "error");
      return;
    }
    setInstallingZip(true);
    try {
      const base64Data = await readFileAsBase64(file);
      await installPluginZip(file.name, base64Data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "读取插件包失败";
      pushToast(msg, "error");
    } finally {
      setInstallingZip(false);
    }
  };

  /** 热重载插件目录 */
  const handleReloadPlugins = async () => {
    setReloadingPlugins(true);
    try {
      await reloadPlugins();
    } finally {
      setReloadingPlugins(false);
    }
  };

  /** 卸载非内置插件 */
  const handleDeletePlugin = async (id: string) => {
    setDeletingPluginId(id);
    try {
      await deletePlugin(id);
    } finally {
      setDeletingPluginId(null);
      setPendingDeletePluginId(null);
    }
  };

  return (
    <>
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = e.target.files?.[0];
          void handlePluginZipSelected(picked);
          e.target.value = "";
        }}
      />

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }} data-setting-id="plugins-skills">
        <span style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>
          支持本地 <code>.zip</code> 插件热安装与故障隔离；新扫描本机 Skill 默认未启用，按需开启使用
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={installingZip}
            onClick={() => zipInputRef.current?.click()}
          >
            {installingZip ? "安装中…" : "+ 导入插件 (.zip)"}
          </button>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={reloadingPlugins}
            onClick={() => void handleReloadPlugins()}
          >
            {reloadingPlugins ? "重载中…" : "↻ 热重载插件"}
          </button>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={scanningSkills}
            onClick={() => void handleScanLocalSkills()}
          >
            {scanningSkills ? "扫描中…" : "扫描本机 Skills"}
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
            <button type="button" className="icon-btn" onClick={() => void confirmLeave().then(confirmed => {
              if (confirmed) setSkillFormOpen(false);
            })}>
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
                <Select
                  className="form-select"
                  value={skillScene}
                  onChange={(e) => setSkillScene(e.target.value as SceneType)}
                >
                  {scenes.map((sc) => (
                    <Select.Option key={sc.id} value={sc.id}>
                      {sc.label}
                    </Select.Option>
                  ))}
                </Select>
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

      <div style={{ fontSize: "var(--ui-font-detail)", fontWeight: 700, color: "var(--text-muted)", marginTop: 4 }}>
        已加载插件 ({plugins.length})
      </div>
      {plugins.map((p) => {
        const errored = isPluginError(p);
        const canUninstall = p.source !== "builtin";
        return (
          <div key={p.id} className={`ext-card ${errored ? "error" : ""}`}>
            <div className="ext-top">
              <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                <strong>{p.name}</strong>
                <span style={{ fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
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
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                {canUninstall && (
                  <button
                    type="button"
                    className="btn btn-danger"
                    style={{ padding: "2px 8px", fontSize: "var(--ui-font-xs)" }}
                    disabled={deletingPluginId === p.id}
                    onClick={() => setPendingDeletePluginId(p.id)}
                  >
                    {deletingPluginId === p.id ? "卸载中…" : "卸载"}
                  </button>
                )}
                {errored ? (
                  <span className="risk-pill no">已隔离</span>
                ) : (
                  <Switch
                    checked={p.enabled}
                    label={`切换插件 ${p.name}`}
                    onClick={() => void togglePlugin(p.id, !p.enabled)}
                  />
                )}
              </div>
            </div>
            <div
              style={{
                fontSize: "var(--ui-font-sm)",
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
        <div className="filter-pills" onKeyDown={focusAdjacentButton} role="tablist" aria-label="Skill 来源筛选">
          <button
            type="button"
            role="tab" aria-selected={sourceFilter === "all"} tabIndex={sourceFilter === "all" ? 0 : -1}
            className={`filter-pill ${sourceFilter === "all" ? "active" : ""}`}
            onClick={() => setSourceFilter("all")}
          >
            全部 ({skillCounts.all})
          </button>
          <button
            type="button"
            role="tab" aria-selected={sourceFilter === "builtin"} tabIndex={sourceFilter === "builtin" ? 0 : -1}
            className={`filter-pill ${sourceFilter === "builtin" ? "active" : ""}`}
            onClick={() => setSourceFilter("builtin")}
          >
            内置 ({skillCounts.builtin})
          </button>
          <button
            type="button"
            role="tab" aria-selected={sourceFilter === "discovered"} tabIndex={sourceFilter === "discovered" ? 0 : -1}
            className={`filter-pill ${sourceFilter === "discovered" ? "active" : ""}`}
            onClick={() => setSourceFilter("discovered")}
          >
            本机已安装 ({skillCounts.discovered})
          </button>
          <button
            type="button"
            role="tab" aria-selected={sourceFilter === "local"} tabIndex={sourceFilter === "local" ? 0 : -1}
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
            ? "暂无可用 Skill。可点击上方「扫描本机 Skills」自动发现本机安装的 SKILL.md，或新建自定义 Skill。"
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
                  <strong><Zap size={15} aria-hidden="true" /> {sk.name}</strong>
                  <Select
                    className="mini-scene-select"
                    value={sk.scene}
                    title="修改默认绑定场景"
                    onChange={(e) => void updateSkillScene(sk.id, e.target.value as SceneType)}
                  >
                    {!scenes.some((sc) => sc.id === sk.scene) && (
                      <Select.Option value={sk.scene}>{resolveSceneMeta(sk.scene, scenes).shortLabel}</Select.Option>
                    )}
                    {scenes.map((sc) => (
                      <Select.Option key={sc.id} value={sc.id}>
                        {sc.shortLabel}
                      </Select.Option>
                    ))}
                  </Select>
                  <span className={`source-tag ${sk.source}`}>
                    {SOURCE_LABELS[sk.source] ?? sk.source}
                  </span>
                  <span className={`source-tag ${sk.enabled ? "builtin" : ""}`}>
                    {sk.enabled ? "已启用" : "未启用"}
                  </span>
                  {sk.always && (
                    <span className="source-tag builtin">常驻</span>
                  )}
                  {parentDisabled && (
                    <span className="risk-pill no">所属插件已停用</span>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                  <span
                    title={sk.always
                      ? "在所属场景中每轮自动加载此 Skill 正文；关闭后仅在选择或任务明确匹配时加载"
                      : "按需加载：选择或任务明确匹配时才加载正文；开启后在所属场景中每轮常驻"}
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}
                  >
                    <span>常驻</span>
                    <Switch
                      checked={sk.always}
                      label={`切换 Skill ${sk.name} 常驻状态`}
                      disabled={!sk.enabled}
                      onClick={() => void updateSkillAlways(sk.id, !sk.always)}
                    />
                  </span>
                  {sk.source === "local" && (
                    <button
                      type="button"
                      className="btn btn-subtle"
                      style={{ padding: "2px 8px", fontSize: "var(--ui-font-xs)" }}
                      onClick={() => openEditSkillForm(sk.id)}
                    >
                      编辑
                    </button>
                  )}
                  <Switch
                    checked={sk.enabled}
                    label={`切换 Skill ${sk.name} 启用状态`}
                    title={sk.enabled ? "点击停用此 Skill" : "点击在 CreaOne 中启用此 Skill"}
                    onClick={() => void toggleSkill(sk.id, !sk.enabled)}
                  />
                </div>
              </div>

              {sk.installPath && (
                <div className="skill-path-line" title={sk.installPath}>
                  {sk.installPath}
                </div>
              )}

              <div className="skill-desc-line" title={previewText}>
                {previewText}
              </div>
            </div>
          );
        })
      )}
      {pendingDeletePlugin && <ConfirmDialog
        tone="danger"
        title={`卸载插件「${pendingDeletePlugin.name}」？`}
        description="卸载后会移除插件文件及其关联 Skills，后续轮次不再加载；已有对话记录和普通文件不会被删除。"
        detail={<div className="extension-impact-confirm">
          <p>来源：{SOURCE_LABELS[pendingDeletePlugin.source] ?? pendingDeletePlugin.source} · v{pendingDeletePlugin.version}</p>
          <p>将同时移除 {pendingDeleteSkills.length} 个关联 Skill{pendingDeleteSkills.length ? "：" : "。"}</p>
          {pendingDeleteSkills.length > 0 && <ul>{pendingDeleteSkills.map(skill =>
            <li key={skill.id}>{skill.name}{skill.enabled ? "（当前启用）" : "（当前停用）"}</li>)}</ul>}
        </div>}
        confirmLabel={deletingPluginId === pendingDeletePlugin.id ? "卸载中…" : "确认卸载"}
        busy={deletingPluginId === pendingDeletePlugin.id}
        onConfirm={() => void handleDeletePlugin(pendingDeletePlugin.id)}
        onCancel={() => setPendingDeletePluginId(null)}
      />}
    </>
  );
};
