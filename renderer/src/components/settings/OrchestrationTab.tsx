/**
 * 设置中心「多 Agent 编排」Tab
 * 支持一键切换内置预设，并按当前模板配置实际执行步骤的引擎与模型及补充提示词。
 * 调节闭环门禁/Worktree/熔断策略与最大审测轮次，并支持同步注入日常对话 Master 提示词。
 */

import { WorkflowIcon } from "../ui/WorkflowIcon";
import { Select } from "../ui/Select";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  AutonomousCollaborationConfig,
  HarnessId,
  HarnessInfo,
  OrchestrationPreset,
  OrchestrationProfile,
  OrchestrationRoleId,
  PublicAgentModelConnection
} from "../../types/contract";
import { apiClient } from "../../api/client";
import { useWorkbench } from "../../stores/workbench";
import { resolveHarnessDisplayMeta } from "../../utils/harness";
import { Switch } from "../ui/Switch";
import {
  ORCHESTRATION_ROLE_ORDER,
  applyOrchestrationPreset,
  cloneOrchestrationProfile,
  orchestrationImplementationMode,
  orchestrationRoleMeta,
  presetRoleIds,
  resolveMatchingPresetId,
  validateOrchestrationProfile
} from "../../utils/orchestration";
import {
  AUTONOMOUS_CONCURRENCY_OPTIONS,
  COLLABORATION_MODE_OPTIONS,
  MAX_AUTONOMOUS_HARNESSES,
  describeAutonomousPool,
  harnessCanWriteWorker,
  normalizeAutonomousConfig,
  toggleEnabledHarness
} from "../../utils/collaborationMode";

const REVIEW_ROUND_OPTIONS = [1, 2, 3, 4, 5] as const;

/** 解析引擎就绪状态文案与样式类名 */
function resolveHarnessReadyMeta(info?: HarnessInfo): {
  label: string;
  tone: "ready" | "unauth" | "offline";
} {
  if (!info) {
    return { label: "未检测到", tone: "offline" };
  }
  if (info.available && info.authenticated) {
    return { label: "已就绪", tone: "ready" };
  }
  if (info.available && !info.authenticated) {
    return { label: "未认证", tone: "unauth" };
  }
  return { label: "未检测", tone: "offline" };
}

export const OrchestrationTab: React.FC = () => {
  const {
    harnesses,
    models,
    orchestrationPresets,
    orchestrationProfile,
    refreshOrchestrationConfig,
    updateOrchestrationProfile,
    setSettingsTab,
    closeSettings,
    openOrchestratorStudio,
    pushToast
  } = useWorkbench();

  const [draft, setDraft] = useState<OrchestrationProfile>(() =>
    cloneOrchestrationProfile(orchestrationProfile)
  );
  const [expandedPrompts, setExpandedPrompts] = useState<Record<OrchestrationRoleId, boolean>>({
    planner: false,
    frontend: false,
    backend: false,
    reviewer: false
  });
  const [saving, setSaving] = useState(false);
  const [agentModelConnections, setAgentModelConnections] = useState<PublicAgentModelConnection[]>([]);

  /** 打开 Tab 时拉取最新预设、编排配置与引擎探测结果 */
  useEffect(() => {
    void refreshOrchestrationConfig();
  }, [refreshOrchestrationConfig]);

  useEffect(() => {
    void apiClient.listAgentModelConnections().then(setAgentModelConnections).catch(() => {});
  }, []);

  // 上一次与服务端同步的配置：用来判断当前草稿是否已被用户改动。
  const syncedProfileRef = useRef(orchestrationProfile);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  /** 服务端最新配置到达时同步到本地草稿；用户已开始修改则保留修改，不被晚到的刷新覆盖。 */
  useEffect(() => {
    const untouched = JSON.stringify(draftRef.current) === JSON.stringify(syncedProfileRef.current);
    syncedProfileRef.current = orchestrationProfile;
    if (untouched) setDraft(cloneOrchestrationProfile(orchestrationProfile));
  }, [orchestrationProfile]);

  const matchingPresetId = useMemo(
    () => resolveMatchingPresetId(draft, orchestrationPresets),
    [draft, orchestrationPresets]
  );
  const implementationMode = useMemo(
    () => orchestrationImplementationMode(draft, orchestrationPresets),
    [draft, orchestrationPresets]
  );
  const configuredRoles = useMemo(
    () => implementationMode === "unified"
      ? ["planner", "frontend", "reviewer"] as OrchestrationRoleId[]
      : [...ORCHESTRATION_ROLE_ORDER],
    [implementationMode]
  );

  const isDirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(orchestrationProfile),
    [draft, orchestrationProfile]
  );

  /** 供 CreaOne 内置引擎快速挑选的已配置模型 ID 列表 */
  const nativeModelIds = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const provider of models) {
      for (const m of provider.models) {
        if (m && !seen.has(m)) {
          seen.add(m);
          list.push(m);
        }
      }
    }
    return list;
  }, [models]);

  const handleSelectPreset = (preset: OrchestrationPreset) => {
    setDraft((prev) => applyOrchestrationPreset(prev, preset));
  };

  const handleRoleHarnessChange = (role: OrchestrationRoleId, harnessId: HarnessId) => {
    setDraft((prev) => {
      const previousSource = prev.roles[role].modelSource ??
        (prev.roles[role].sharedConnectionId ? "creaone" : "inherit");
      const next: OrchestrationProfile = {
        ...prev,
        presetId: prev.presetId,
        roles: {
          ...prev.roles,
          [role]: {
            ...prev.roles[role],
            harnessId,
            modelSource: previousSource === "native" ? "native" : "inherit",
            modelId: "",
            sharedConnectionId: ""
          }
        }
      };
      return next;
    });
  };

  const handleRoleModelChange = (role: OrchestrationRoleId, modelId: string) => {
    setDraft((prev) => ({
      ...prev,
      roles: {
        ...prev.roles,
        [role]: {
          ...prev.roles[role],
          modelId
        }
      }
    }));
  };

  const handleRoleModelSourceChange = (role: OrchestrationRoleId, modelSource: "inherit" | "native" | "creaone") => {
    setDraft((prev) => {
      const current = prev.roles[role];
      const connections = agentModelConnections.filter(item =>
        item.supportedHarnesses.includes(current.harnessId));
      const connection = modelSource === "creaone"
        ? connections.find(item => item.id === current.sharedConnectionId) ?? connections[0]
        : undefined;
      return {
        ...prev,
        roles: {
          ...prev.roles,
          [role]: {
            ...current,
            modelSource,
            sharedConnectionId: connection?.id ?? "",
            modelId: connection?.models[0] ?? ""
          }
        }
      };
    });
  };

  const handleRoleSharedConnectionChange = (role: OrchestrationRoleId, connectionId: string) => {
    const connection = agentModelConnections.find(item => item.id === connectionId);
    setDraft(prev => ({
      ...prev,
      roles: {
        ...prev.roles,
        [role]: {
          ...prev.roles[role],
          modelSource: "creaone",
          sharedConnectionId: connection ? connection.id : "",
          modelId: connection ? connection.models[0] ?? "" : "",
        }
      }
    }));
  };

  const handleRoleExtraPromptChange = (role: OrchestrationRoleId, extraPrompt: string) => {
    setDraft((prev) => ({
      ...prev,
      roles: {
        ...prev.roles,
        [role]: {
          ...prev.roles[role],
          extraPrompt
        }
      }
    }));
  };

  const handleTogglePolicy = (
    key:
      | "requirePlanApproval"
      | "useWorktreeForParallel"
      | "haltOnContractConflict"
      | "haltOnRepeatedError"
      | "injectIntoMasterPrompt"
  ) => {
    setDraft((prev) => ({
      ...prev,
      [key]: !prev[key]
    }));
  };

  const handleReset = () => {
    setDraft(cloneOrchestrationProfile(orchestrationProfile));
  };

  /** 普通聊天的自主协同配置：缺失字段按默认值补全，手动引擎池允许为空（运行时降级为单 Agent）。 */
  const autonomous = useMemo(() => normalizeAutonomousConfig(draft.autonomous), [draft.autonomous]);
  const autonomousPool = useMemo(() => describeAutonomousPool(autonomous, harnesses), [autonomous, harnesses]);
  const patchAutonomous = (patch: Partial<AutonomousCollaborationConfig>) =>
    setDraft((prev) => ({ ...prev, autonomous: { ...normalizeAutonomousConfig(prev.autonomous), ...patch } }));

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;

    const validation = validateOrchestrationProfile(draft);
    if (!validation.valid) {
      pushToast(validation.errors[0] || "编排配置参数不合法", "error");
      return;
    }

    setSaving(true);
    try {
      const payload: OrchestrationProfile = {
        ...draft,
        presetId: matchingPresetId === "custom" ? draft.presetId : matchingPresetId,
        implementationMode
      };
      const saved = await updateOrchestrationProfile(payload);
      if (saved) {
        syncedProfileRef.current = saved;
        setDraft(cloneOrchestrationProfile(saved));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="orch-tab-form" onSubmit={handleSave}>
      {/* 0. 普通聊天的自主协同：与下方固定流程与 Studio 编排分开配置、分开限流 */}
      <div className="ext-card orch-autonomous-card" data-testid="orch-autonomous-card">
        <div className="ext-top">
          <div>
            <strong>自主协同（普通聊天）</strong>
            <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", marginTop: 2 }}>
              只作用于普通对话里主 Agent 自主派出的 Worker 与内置子代理，不影响固定编排与自由 DAG。
              每条消息发送时冻结配置，运行中修改不影响在途与排队任务。
            </div>
          </div>
        </div>

        <div className="orch-rounds-row">
          <div>
            <strong style={{ fontSize: "var(--ui-font-control)" }}>默认模式</strong>
            <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)" }}>
              新会话的初始模式；输入框左下角的开关可按会话临时切换。
            </div>
          </div>
          <div className="orch-rounds-pills" role="radiogroup" aria-label="默认模式">
            {COLLABORATION_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={autonomous.defaultMode === opt.id}
                className={`orch-round-pill tone-${opt.tone} ${autonomous.defaultMode === opt.id ? "active" : ""}`}
                title={opt.description}
                data-testid={`autonomous-mode-${opt.id}`}
                onClick={() => patchAutonomous({ defaultMode: opt.id })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="orch-rounds-row">
          <div>
            <strong style={{ fontSize: "var(--ui-font-control)" }}>最大并发数</strong>
            <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)" }}>
              普通聊天中 Worker 与内置子代理共用的并发上限（1 ~ 4，默认 4）。
            </div>
          </div>
          <div className="orch-rounds-pills" role="group" aria-label="最大并发数">
            {AUTONOMOUS_CONCURRENCY_OPTIONS.map((num) => (
              <button
                key={num}
                type="button"
                className={`orch-round-pill ${autonomous.maxConcurrency === num ? "active" : ""}`}
                onClick={() => patchAutonomous({ maxConcurrency: num })}
              >
                {num}
              </button>
            ))}
          </div>
        </div>

        <div className="orch-policies-list">
          <div className="orch-policy-item">
            <div>
              <div className="orch-policy-title">可用引擎池</div>
              <div className="orch-policy-desc" data-testid="autonomous-pool-summary">{autonomousPool.text}</div>
            </div>
            <div className="orch-autonomous-policy" role="radiogroup" aria-label="引擎选择策略">
              <button
                type="button"
                role="radio"
                aria-checked={autonomous.harnessPolicy === "auto_all"}
                className={autonomous.harnessPolicy === "auto_all" ? "active" : ""}
                onClick={() => patchAutonomous({ harnessPolicy: "auto_all" })}
              >
                自动使用全部已就绪引擎
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={autonomous.harnessPolicy === "manual"}
                className={autonomous.harnessPolicy === "manual" ? "active" : ""}
                onClick={() => patchAutonomous({ harnessPolicy: "manual" })}
              >
                手动选择引擎
              </button>
            </div>
          </div>

          {autonomous.harnessPolicy === "manual" && (
            <div className="orch-autonomous-pool" role="group" aria-label="手动选择的引擎">
              {harnesses.length === 0 && <div className="orch-policy-desc">尚未配置任何引擎。</div>}
              {harnesses.map((info) => {
                const meta = resolveHarnessDisplayMeta(info.id, harnesses);
                const ready = resolveHarnessReadyMeta(info);
                const checked = autonomous.enabledHarnesses.includes(info.id);
                // 达到数量上限后未勾选项置灰，已勾选项始终可以取消。
                const disabled = !checked && autonomous.enabledHarnesses.length >= MAX_AUTONOMOUS_HARNESSES;
                return (
                  <label key={info.id} className={`orch-autonomous-harness ${checked ? "checked" : ""}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      aria-label={`使用 ${meta.name} 作为自主协同引擎`}
                      onChange={(e) =>
                        patchAutonomous({
                          enabledHarnesses: toggleEnabledHarness(autonomous.enabledHarnesses, info.id, e.target.checked)
                        })
                      }
                    />
                    <span className={`harness-badge tone-${meta.badgeTone}`}>{meta.shortLabel}</span>
                    <span className={`orch-ready-dot ${ready.tone}`} title={info.reason ?? undefined}>{ready.label}</span>
                    <span className="source-tag">{harnessCanWriteWorker(info) ? "可写" : "仅只读"}</span>
                  </label>
                );
              })}
              {autonomous.enabledHarnesses.length === 0 && (
                <div className="orch-autonomous-empty" role="status">
                  未选择任何引擎，自主协同将自动降级为单 Agent
                </div>
              )}
            </div>
          )}

          <div className="orch-policy-item">
            <div>
              <div className="orch-policy-title">写入型 Worker 优先使用独立 Worktree</div>
              <div className="orch-policy-desc">
                需要改动文件的子 Agent 默认在独立工作树中执行，真实 Diff 核对声明范围后才允许采纳合并；
                关闭后仍在主工作区写入并逐项审批。
              </div>
            </div>
            <Switch
              checked={autonomous.preferWorktreeForWrites}
              label="写入型 Worker 优先使用独立 Worktree"
              onClick={() => patchAutonomous({ preferWorktreeForWrites: !autonomous.preferWorktreeForWrites })}
            />
          </div>
        </div>
      </div>

      {/* 1. 一键预设切换卡片 */}
      <div className="ext-card">
        <div className="ext-top">
          <div>
            <strong>编排规则预设模板</strong>
            <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", marginTop: 2 }}>
              点击预设一键选择流程拓扑和各步骤执行引擎；也可在下方自由微调形成自定义组合。
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className={`source-tag ${matchingPresetId === "custom" ? "team" : "builtin"}`}>
              {matchingPresetId === "custom"
                ? "当前：自定义组合"
                : `当前匹配：${orchestrationPresets.find((p) => p.id === matchingPresetId)?.name ?? matchingPresetId}`}
            </span>
            <button
              type="button"
              className="btn btn-subtle"
              style={{ padding: "4px 10px", fontSize: "var(--ui-font-sm)" }}
              onClick={() => {
                closeSettings();
                openOrchestratorStudio("design");
              }}
            >
              🎨 打开可视化编排画布
            </button>
          </div>
        </div>

        <div className="orch-preset-grid">
          {orchestrationPresets.map((preset) => {
            const matched = matchingPresetId === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                className={`orch-preset-card ${matched ? "active" : ""}`}
                onClick={() => handleSelectPreset(preset)}
              >
                <div className="orch-preset-head">
                  <strong>{preset.name}</strong>
                  {matched && <span className="orch-preset-active-badge">✓ 当前匹配</span>}
                </div>
                <div className="orch-preset-desc">{preset.description}</div>
                <div className="orch-preset-roles">
                  {presetRoleIds(preset).map((roleId) => {
                    const roleMeta = orchestrationRoleMeta(roleId, preset.implementationMode ?? "standard");
                    const hId = preset.roles[roleId]?.harnessId ?? "creaone-native";
                    const hMeta = resolveHarnessDisplayMeta(hId, harnesses);
                    return (
                      <span key={roleId} className="orch-preset-role-chip">
                        {roleMeta.shortLabel}: {hMeta.shortLabel}
                      </span>
                    );
                  })}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. 当前模板实际执行的步骤配置 */}
      <div className="orch-roles-grid">
        {configuredRoles.map((roleId) => {
          const roleMeta = orchestrationRoleMeta(roleId, implementationMode);
          const roleCfg = draft.roles[roleId];
          const selectedHarnessInfo = harnesses.find((h) => h.id === roleCfg.harnessId);
          const sharedConnections = agentModelConnections.filter(connection =>
            connection.supportedHarnesses.includes(roleCfg.harnessId));
          const roleModelSource = roleCfg.modelSource ??
            (roleCfg.sharedConnectionId ? "creaone" : "inherit");
          const selectedSharedConnection = sharedConnections.find(connection =>
            connection.id === (roleModelSource === "creaone"
              ? roleCfg.sharedConnectionId
              : roleModelSource === "inherit" ? selectedHarnessInfo?.sharedConnectionId : undefined));
          const nativeReady = Boolean(selectedHarnessInfo?.available &&
            (selectedHarnessInfo.nativeAuthenticated ?? selectedHarnessInfo.authenticated));
          const roleReady = Boolean(selectedHarnessInfo?.available && (
            roleModelSource === "native"
              ? nativeReady
              : roleModelSource === "creaone"
                ? Boolean(selectedSharedConnection)
                : selectedHarnessInfo?.sharedConnectionId
                  ? Boolean(selectedSharedConnection)
                  : nativeReady
          ));
          const readyMeta = roleReady
            ? { label: "已就绪", tone: "ready" as const }
            : roleModelSource === "creaone" && !selectedSharedConnection
              ? { label: "连接不可用", tone: "unauth" as const }
            : resolveHarnessReadyMeta(selectedHarnessInfo);
          const modelSuggestions =
            roleCfg.harnessId === "creaone-native"
              ? nativeModelIds.map((id) => ({ id, label: id }))
              : selectedSharedConnection
                ? selectedSharedConnection.models.map(id => ({ id, label: id }))
              : (selectedHarnessInfo?.models ?? []).map((m) => ({
                  id: m.id,
                  label: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id
                }));
          const datalistId = `orch-models-${roleId}`;
          const promptOpen = expandedPrompts[roleId];
          const hasExtraPrompt = Boolean(roleCfg.extraPrompt.trim());

          return (
            <div key={roleId} className="ext-card orch-role-card">
              <div className="ext-top">
                <div className="orch-role-title-wrap">
                  <span className="orch-role-icon"><WorkflowIcon role={roleId} /></span>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <strong>{roleMeta.label}</strong>
                      <span className="source-tag">{roleMeta.constraintTag}</span>
                    </div>
                    <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)", marginTop: 2 }}>
                      {roleMeta.description}
                    </div>
                  </div>
                </div>

                <span
                  className={`orch-ready-pill ${readyMeta.tone}`}
                  title={selectedHarnessInfo?.reason ?? readyMeta.label}
                >
                  <span className={`orch-ready-dot ${readyMeta.tone}`} />
                  {readyMeta.label}
                </span>
              </div>

              <div className="orch-role-fields">
                <div className="form-field">
                  <label className="form-label" htmlFor={`orch-harness-${roleId}`}>
                    执行引擎
                  </label>
                  <Select
                    id={`orch-harness-${roleId}`}
                    className="form-select"
                    value={roleCfg.harnessId}
                    onChange={(e) => handleRoleHarnessChange(roleId, e.target.value as HarnessId)}
                  >
                    {harnesses.map((h) => {
                      const statusMeta = resolveHarnessReadyMeta(h);
                      return (
                        <Select.Option key={h.id} value={h.id}>
                          {h.name}（{statusMeta.label}）
                        </Select.Option>
                      );
                    })}
                  </Select>
                </div>

                <div className="form-field">
                  {roleCfg.harnessId !== "creaone-native" && (
                    <>
                      <label className="form-label" htmlFor={`orch-model-source-${roleId}`}>
                        模型来源
                      </label>
                      <Select
                        id={`orch-model-source-${roleId}`}
                        className="form-select"
                        value={roleModelSource}
                        onChange={e => handleRoleModelSourceChange(
                          roleId, e.target.value as "inherit" | "native" | "creaone"
                        )}
                      >
                        <Select.Option value="inherit">继承 {selectedHarnessInfo?.name ?? roleCfg.harnessId} 的默认模型来源</Select.Option>
                        <Select.Option value="native">使用 Agent 自己的配置（原生）</Select.Option>
                        <Select.Option
                          value="creaone"
                          disabled={sharedConnections.length === 0 && !roleCfg.sharedConnectionId}
                        >
                          指定 CreaOne 共享模型
                        </Select.Option>
                      </Select>
                    </>
                  )}
                  {roleCfg.harnessId !== "creaone-native" && roleModelSource === "creaone" && (
                    <>
                      <label className="form-label" htmlFor={`orch-shared-${roleId}`}>
                        共享连接
                      </label>
                      <Select
                        id={`orch-shared-${roleId}`}
                        className="form-select"
                        value={roleCfg.sharedConnectionId ?? ""}
                        onChange={e => handleRoleSharedConnectionChange(roleId, e.target.value)}
                      >
                        {roleCfg.sharedConnectionId && !selectedSharedConnection && (
                          <Select.Option value={roleCfg.sharedConnectionId} disabled>
                            已失效的连接 · {roleCfg.sharedConnectionId}
                          </Select.Option>
                        )}
                        {sharedConnections.map(connection => (
                          <Select.Option key={connection.id} value={connection.id}>
                            CreaOne · {connection.name}
                          </Select.Option>
                        ))}
                      </Select>
                    </>
                  )}
                  <label className="form-label" htmlFor={`orch-model-${roleId}`}>
                    {selectedSharedConnection
                      ? "共享模型"
                      : roleModelSource === "native"
                        ? "Agent 原生模型（留空使用默认）"
                        : "指定模型（留空跟随默认来源）"}
                  </label>
                  <div className="orch-model-input-wrap">
                    <input
                      id={`orch-model-${roleId}`}
                      type="text"
                      list={modelSuggestions.length > 0 ? datalistId : undefined}
                      className="form-input"
                      value={roleCfg.modelId}
                      onChange={(e) => handleRoleModelChange(roleId, e.target.value)}
                      placeholder={
                        selectedHarnessInfo?.defaultModel
                          ? `默认：${selectedHarnessInfo.defaultModel}`
                          : "留空跟随默认模型，或直接输入模型 ID"
                      }
                    />
                    {modelSuggestions.length > 0 && (
                      <Select
                        aria-label={`${roleMeta.label}快速选择模型`}
                        className="form-select orch-model-quick-select"
                        value={
                          modelSuggestions.some((item) => item.id === roleCfg.modelId)
                            ? roleCfg.modelId
                            : ""
                        }
                        onChange={(e) => handleRoleModelChange(roleId, e.target.value)}
                      >
                        <Select.Option value="">默认 / 列表选择</Select.Option>
                        {modelSuggestions.map((m) => (
                          <Select.Option key={m.id} value={m.id}>
                            {m.label}
                          </Select.Option>
                        ))}
                      </Select>
                    )}
                  </div>
                  {modelSuggestions.length > 0 && (
                    <datalist id={datalistId}>
                      {modelSuggestions.map((m) => (
                        <option key={m.id} value={m.id} />
                      ))}
                    </datalist>
                  )}
                </div>
              </div>

              {readyMeta.tone !== "ready" && (
                <div className={`harness-reason-banner ${readyMeta.tone}`}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap"
                    }}
                  >
                    <span>
                      {selectedHarnessInfo?.reason ||
                        `引擎「${resolveHarnessDisplayMeta(roleCfg.harnessId, harnesses).name}」当前未就绪，启动流水线时将拦截并提示处理。`}
                    </span>
                    <button
                      type="button"
                      className="btn btn-subtle"
                      style={{ padding: "3px 8px", fontSize: "var(--ui-font-detail)" }}
                      onClick={() => setSettingsTab("harnesses")}
                    >
                      前往引擎设置检查
                    </button>
                  </div>
                </div>
              )}

              <div className="orch-extra-prompt-box">
                <button
                  type="button"
                  className="orch-extra-toggle"
                  onClick={() =>
                    setExpandedPrompts((prev) => ({
                      ...prev,
                      [roleId]: !prev[roleId]
                    }))
                  }
                >
                  <span>{promptOpen ? "▾ 收起补充提示词" : "▸ 填写补充提示词（可选）"}</span>
                  {hasExtraPrompt && <span className="source-tag local">已配置</span>}
                </button>
                {promptOpen && (
                  <textarea
                    className="form-textarea"
                    rows={3}
                    style={{ minHeight: 68, marginTop: 6 }}
                    value={roleCfg.extraPrompt}
                    onChange={(e) => handleRoleExtraPromptChange(roleId, e.target.value)}
                    placeholder={`为「${roleMeta.label}」附加专项约束或项目规范（例如：优先使用现有组件库、严禁修改契约等）`}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* 3. 流程控制与双轨同步策略 */}
      <div className="ext-card">
        <div className="ext-top">
          <div>
            <strong>闭环流程控制与 Master 同步策略</strong>
            <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", marginTop: 2 }}>
              所有配置、规格书、审测单与流水线实例均保存在 CreaOne 本地数据库，绝不在目标业务仓库写入临时文件。
            </div>
          </div>
        </div>

        <div className="orch-rounds-row">
          <div>
            <strong style={{ fontSize: "var(--ui-font-control)" }}>最大审测返工轮次（1 ~ 5）</strong>
            <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)" }}>
              审测未通过时按责任方派发修复后复审；超过上限将自动触发熔断保护。
            </div>
          </div>
          <div className="orch-rounds-pills" role="group" aria-label="最大审测轮次">
            {REVIEW_ROUND_OPTIONS.map((num) => (
              <button
                key={num}
                type="button"
                className={`orch-round-pill ${draft.maxReviewRounds === num ? "active" : ""}`}
                onClick={() => setDraft((prev) => ({ ...prev, maxReviewRounds: num }))}
              >
                {num} 轮
              </button>
            ))}
          </div>
        </div>

        <div className="orch-policies-list">
          <div className="orch-policy-item">
            <div>
              <div className="orch-policy-title">规划完成后等待人工确认门禁</div>
              <div className="orch-policy-desc">
                规划阶段产出架构规格与任务拆解后暂停，等待点击「确认开始实现」或提交修改意见重规划。
              </div>
            </div>
            <Switch
              checked={draft.requirePlanApproval}
              label="规划完成后等待人工确认门禁"
              onClick={() => handleTogglePolicy("requirePlanApproval")}
            />
          </div>

          <div className="orch-policy-item">
            <div>
              <div className="orch-policy-title">前后端并行使用 Git Worktree 并自动合并</div>
              <div className="orch-policy-desc">
                在 Git 代码仓库中并行执行前后端任务时隔离工作树，全部完成后自动合并回主工作区并保留检查点。
              </div>
            </div>
            <Switch
              checked={draft.useWorktreeForParallel}
              label="前后端并行使用 Git Worktree 并自动合并"
              onClick={() => handleTogglePolicy("useWorktreeForParallel")}
            />
          </div>

          <div className="orch-policy-item">
            <div>
              <div className="orch-policy-title">跨端接口契约冲突自动熔断</div>
              <div className="orch-policy-desc">
                审测发现 `owner = contract` 的严重契约冲突时立即熔断交由人工裁决，避免盲目改写。
              </div>
            </div>
            <Switch
              checked={draft.haltOnContractConflict}
              label="跨端接口契约冲突自动熔断"
              onClick={() => handleTogglePolicy("haltOnContractConflict")}
            />
          </div>

          <div className="orch-policy-item">
            <div>
              <div className="orch-policy-title">连续同错自动熔断保护</div>
              <div className="orch-policy-desc">
                连续两轮审测出现完全一致的主要问题指纹时停止循环并生成诊断摘要。
              </div>
            </div>
            <Switch
              checked={draft.haltOnRepeatedError}
              label="连续同错自动熔断保护"
              onClick={() => handleTogglePolicy("haltOnRepeatedError")}
            />
          </div>

          <div className="orch-policy-item highlight">
            <div>
              <div className="orch-policy-title">同步注入日常对话 Master 提示词</div>
              <div className="orch-policy-desc">
                开启后，日常自由对话中的主引擎（Master）在调用协同派单工具时，将自动感知并遵循以上四角色分工策略。
              </div>
            </div>
            <Switch
              checked={draft.injectIntoMasterPrompt}
              label="同步注入日常对话 Master 提示词"
              onClick={() => handleTogglePolicy("injectIntoMasterPrompt")}
            />
          </div>
        </div>
      </div>

      {/* 4. 底部保存操作栏 */}
      <div className="orch-save-bar">
        <span style={{ fontSize: "var(--ui-font-sm)", color: isDirty ? "var(--amber)" : "var(--text-secondary)" }}>
          {isDirty ? "存在未保存的编排规则修改" : "当前编排规则已与本地配置库同步"}
        </span>
        <div style={{ display: "flex", gap: 8 }}>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={!isDirty || saving}
            onClick={handleReset}
          >
            撤销更改
          </button>
          <button type="submit" className="btn btn-accent" disabled={saving}>
            {saving ? "保存中…" : "保存编排规则"}
          </button>
        </div>
      </div>
    </form>
  );
};
