/**
 * 个人 Bot 主页
 * 融入 CreaOne 现有三栏架构（无多余 Icon Rail，非对话态不展示右侧栏），
 * 与工作台、设置中心共用轻量化视觉语言与统一厂商/引擎/模型图标体系。
 */

import { focusAdjacentButton } from "../utils/buttonNavigation";
import { formatDisplayAmount, formatMultiCurrencyCostSummary, hasCostSummaryData } from "../utils/costFormat";
import { useCostDisplay } from "../hooks/useCostDisplay";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Clock3,
  MessageSquare,
  Pin,
  Plus,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import { useUnsavedChangesGuard } from "../hooks/useUnsavedChangesGuard";
import { confirmDiscardUnsavedChanges } from "../utils/unsavedChanges";
import { confirmAction } from "../utils/appDialog";
import { createLiveOpenHandler } from "../utils/projectControlLive";
import { rememberTaskFocus } from "../utils/taskFocus";
import { ConfirmDialog } from "./ConfirmDialog";
import type {
  AssistantActionDraft,
  AssistantEngineSpec,
  AssistantMemory,
  AssistantMemoryKind,
  AssistantPermissionCap,
  AssistantProfile,
  AssistantTopic,
  AssistantUsageSummary,
  AssistantWatch,
  HarnessInfo,
  ModelProvider,
  ProjectTask,
  PublicAgentModelConnection,
} from "../types/contract";
import {
  buildAssistantModelChoices,
  findAssistantEngineChoice,
  formatAssistantEngineDisplay,
  isSameAssistantEngineSpec,
  resolveAssistantSpecMeta,
} from "../utils/assistantRouting";
import { formatWatchNextDue, resolveWatchStatusLabel } from "../utils/assistantWatchFormat";
import { topicsAffectedByMemory } from "../utils/assistantMemoryImpact";
import { assistantTaskDraftPreview } from "../utils/assistantDraftPreview";
import { EngineBrandIcon, ModelBrandIcon, ProviderBrandIcon } from "./icons/ModelBrandIcon";
import { resolveModelBrand, resolveProviderBrand } from "./icons/brandResolve";

type AssistantTab = "topics" | "memory" | "watches" | "drafts";

const taskStatusLabelMap: Record<string, string> = {
  todo: "待办",
  queued: "排队中",
  in_progress: "执行中",
  waiting_approval: "待审批",
  pending_acceptance: "待验收",
  done: "已完成",
  failed: "执行失败",
  cancelled: "已取消",
  needs_review: "待核对",
};

const memoryKindLabelMap: Record<AssistantMemoryKind, string> = {
  rule: "规则",
  fact: "事实",
  experience: "项目经验",
};

/** 展示执行底座的引擎、连接/供应商与模型图标。 */
function AssistantSpecIcons({
  spec,
  harnesses,
  models,
  connections,
  showProvider = false,
  size = 13,
}: {
  spec: AssistantEngineSpec | null | undefined;
  harnesses: readonly HarnessInfo[];
  models: readonly ModelProvider[];
  connections: readonly PublicAgentModelConnection[];
  showProvider?: boolean;
  size?: number;
}) {
  const meta = resolveAssistantSpecMeta(spec, { harnesses, models, connections });
  const providerBrand = meta.providerId
    ? resolveProviderBrand({
        id: meta.providerId,
        name: meta.providerName,
        baseUrl: meta.baseUrl,
      })
    : null;
  const modelBrand = meta.modelId
    ? resolveModelBrand(meta.modelId, providerBrand ?? "generic")
    : null;
  return (
    <>
      <EngineBrandIcon harnessId={meta.engineId} size={size} />
      {showProvider && meta.providerId && (
        <ProviderBrandIcon
          provider={{ id: meta.providerId, name: meta.providerName, baseUrl: meta.baseUrl }}
          size={size}
        />
      )}
      {modelBrand && <ModelBrandIcon brand={modelBrand} size={size} />}
    </>
  );
}

/** 根据任务状态返回轻量语义徽标样式变体。 */
function resolveTaskBadgeTone(status: string | undefined, loadFailed: boolean): string {
  if (loadFailed && !status) return "is-amber";
  if (status === "done") return "is-green";
  if (status === "failed") return "is-red";
  if (status === "in_progress" || status === "waiting_approval") return "is-accent";
  return "";
}

/** 根据守望状态文案返回轻量语义徽标样式变体。 */
function resolveWatchBadgeTone(statusLabel: string): string {
  if (statusLabel === "运行中") return "is-green";
  if (statusLabel === "全局已暂停" || statusLabel === "已暂停") return "is-amber";
  return "";
}

/** 个人助手设置弹窗（分组式左右对照布局，复用设置中心视觉语言）。 */
function AssistantSettingsDialog({
  profile,
  workspaces,
  onClose,
  onSaved,
}: {
  profile: AssistantProfile;
  workspaces: Array<{ id: string; name: string; kind: string }>;
  onClose: () => void;
  onSaved: (next: AssistantProfile) => void;
}) {
  const workbench = useWorkbench();
  const { pushToast } = workbench;
  const harnesses = workbench.harnesses ?? [];
  const models = workbench.models ?? [];
  const connections = workbench.agentModelConnections ?? [];
  const projectWorkspaces = useMemo(
    () => workspaces.filter((w) => w.kind !== "personal"),
    [workspaces],
  );
  const [name, setName] = useState(profile.name);
  const [stylePrompt, setStylePrompt] = useState(profile.stylePrompt);
  const [permissionCap, setPermissionCap] = useState<AssistantPermissionCap>(profile.permissionCap);
  const [authorizedIds, setAuthorizedIds] = useState<string[]>(profile.authorizedWorkspaceIds);
  const [defaultHarnessId, setDefaultHarnessId] = useState(profile.defaultHarnessId);
  const initialDefaultSpec: AssistantEngineSpec = {
    harnessId: profile.defaultHarnessId,
    providerId: profile.defaultProviderId,
    modelId: profile.defaultModelId,
    modelSource: profile.defaultModelSource,
  };
  const initialChoices = buildAssistantModelChoices({
    harnessId: profile.defaultHarnessId,
    harnesses,
    models,
    connections,
  });
  const initialSnapshotRef = useRef({
    revision: profile.revision,
    name: profile.name,
    stylePrompt: profile.stylePrompt,
    permissionCap: profile.permissionCap,
    authorizedWorkspaceIds: profile.authorizedWorkspaceIds,
    defaultHarnessId: profile.defaultHarnessId,
    defaultProviderId: profile.defaultProviderId,
    defaultModelId: profile.defaultModelId,
    defaultModelSource: profile.defaultModelSource,
    ambientMemoryEnabled: profile.ambientMemoryEnabled,
    proactiveEnabled: profile.proactiveEnabled,
    memoryUpkeepEnabled: profile.memoryUpkeepEnabled,
  });
  const [defaultModelValue, setDefaultModelValue] = useState(
    findAssistantEngineChoice(initialChoices, initialDefaultSpec)?.value
      ?? (initialDefaultSpec.modelId ? `__unavailable__::${initialDefaultSpec.harnessId}::${initialDefaultSpec.modelSource}::${initialDefaultSpec.providerId}::${initialDefaultSpec.modelId}` : (initialChoices[0]?.value ?? "")),
  );
  const modelChoices = useMemo(() => {
    const base = buildAssistantModelChoices({ harnessId: defaultHarnessId, harnesses, models, connections });
    // P1-09：若原配置模型暂不可用且引擎未变，保留原配置占位项，防止保存其他字段时静默更换模型。
    if (defaultHarnessId === initialSnapshotRef.current.defaultHarnessId
      && initialSnapshotRef.current.defaultModelId
      && !findAssistantEngineChoice(base, initialDefaultSpec)) {
      const value = `__unavailable__::${initialSnapshotRef.current.defaultHarnessId}::${initialSnapshotRef.current.defaultModelSource}::${initialSnapshotRef.current.defaultProviderId}::${initialSnapshotRef.current.defaultModelId}`;
      return [
        {
          value,
          label: `${initialSnapshotRef.current.defaultModelId}（当前配置，暂不可用）`,
          group: "当前配置",
          spec: {
            harnessId: initialSnapshotRef.current.defaultHarnessId,
            providerId: initialSnapshotRef.current.defaultProviderId,
            modelId: initialSnapshotRef.current.defaultModelId,
            modelSource: initialSnapshotRef.current.defaultModelSource,
          },
        },
        ...base,
      ];
    }
    return base;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultHarnessId, harnesses, models, connections]);
  const groupedModelChoices = useMemo(() => {
    const groups: Array<{ group: string; items: typeof modelChoices }> = [];
    const map = new Map<string, typeof modelChoices>();
    for (const item of modelChoices) {
      let bucket = map.get(item.group);
      if (!bucket) {
        bucket = [];
        map.set(item.group, bucket);
        groups.push({ group: item.group, items: bucket });
      }
      bucket.push(item);
    }
    return groups;
  }, [modelChoices]);
  const selectedDefaultSpec: AssistantEngineSpec = (
    modelChoices.find((item) => item.value === defaultModelValue) ?? modelChoices[0]
  )?.spec ?? {
    harnessId: defaultHarnessId.trim() || "creaone-native",
    providerId: "",
    modelId: "",
    modelSource: "default",
  };
  const harnessOptions = useMemo(() => {
    if (harnesses.length > 0) {
      return harnesses.map((h) => ({ id: h.id, label: h.id === "creaone-native" ? "CreaOne 内置（推荐）" : (h.name || h.id) }));
    }
    return [
      { id: "creaone-native", label: "CreaOne 内置（推荐）" },
      { id: "claude-code", label: "Claude Code" },
      { id: "codex", label: "Codex" },
      { id: "pi", label: "Pi" },
    ];
  }, [harnesses]);
  const [ambientMemoryEnabled, setAmbientMemoryEnabled] = useState(profile.ambientMemoryEnabled);
  const [proactiveEnabled, setProactiveEnabled] = useState(profile.proactiveEnabled);
  const [memoryUpkeepEnabled, setMemoryUpkeepEnabled] = useState(profile.memoryUpkeepEnabled);
  const [saving, setSaving] = useState(false);
  const chosenDefault = modelChoices.find((item) => item.value === defaultModelValue) ?? modelChoices[0];
  const chosenDefaultSpec: AssistantEngineSpec = chosenDefault?.spec ?? {
    harnessId: defaultHarnessId,
    providerId: "",
    modelId: "",
    modelSource: "default",
  };
  const snap = initialSnapshotRef.current;
  const settingsDirty =
    name.trim() !== snap.name || stylePrompt.trim() !== snap.stylePrompt ||
    permissionCap !== snap.permissionCap ||
    authorizedIds.length !== snap.authorizedWorkspaceIds.length ||
    authorizedIds.some((id) => !snap.authorizedWorkspaceIds.includes(id)) ||
    chosenDefaultSpec.harnessId !== snap.defaultHarnessId ||
    chosenDefaultSpec.providerId !== snap.defaultProviderId ||
    chosenDefaultSpec.modelId !== snap.defaultModelId ||
    chosenDefaultSpec.modelSource !== snap.defaultModelSource ||
    ambientMemoryEnabled !== snap.ambientMemoryEnabled ||
    proactiveEnabled !== snap.proactiveEnabled ||
    memoryUpkeepEnabled !== snap.memoryUpkeepEnabled;
  useUnsavedChangesGuard(settingsDirty, "个人助手设置", "assistant-settings");
  const requestClose = async () => {
    if (await confirmDiscardUnsavedChanges("assistant-settings")) onClose();
  };

  const toggleWorkspace = (id: string) => {
    setAuthorizedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      pushToast("助手名称不能为空", "error");
      return;
    }
    const addedWorkspaceIds = authorizedIds.filter(id => !snap.authorizedWorkspaceIds.includes(id));
    const expandsAccess = addedWorkspaceIds.length > 0 ||
      (snap.permissionCap === "read_only" && permissionCap === "standard");
    if (expandsAccess) {
      const addedNames = addedWorkspaceIds.map(id =>
        projectWorkspaces.find(workspace => workspace.id === id)?.name ?? id);
      const confirmed = await confirmAction({
        title: "扩大个人助手访问范围？",
        description: [
          addedNames.length ? `本次新增项目：${addedNames.join("、")}` : "",
          snap.permissionCap === "read_only" && permissionCap === "standard"
            ? "权限上限将从只读保护调整为标准审批。" : "",
          "保存后，后续轮次可按新范围读取或派发任务；撤销项目会立即停用关联提醒并清理待处理授权范围。",
        ].filter(Boolean).join("\n"),
        confirmLabel: "确认扩大并保存",
        cancelLabel: "返回检查",
        tone: "primary",
      });
      if (!confirmed) return;
    }
    setSaving(true);
    try {
      // P1-09：仅提交打开弹窗后实际改动的脏字段 + 冻结 revision，避免覆盖其他窗口并发变更。
      const snap = initialSnapshotRef.current;
      const patch: Record<string, unknown> = { expectedRevision: snap.revision };
      if (name.trim() !== snap.name) patch.name = name.trim();
      if (stylePrompt.trim() !== snap.stylePrompt) patch.stylePrompt = stylePrompt.trim();
      if (permissionCap !== snap.permissionCap) patch.permissionCap = permissionCap;
      const authChanged = authorizedIds.length !== snap.authorizedWorkspaceIds.length
        || authorizedIds.some((id) => !snap.authorizedWorkspaceIds.includes(id));
      if (authChanged) patch.authorizedWorkspaceIds = authorizedIds;

      const chosen = modelChoices.find((item) => item.value === defaultModelValue) ?? modelChoices[0];
      const chosenSpec: AssistantEngineSpec = chosen?.spec ?? {
        harnessId: defaultHarnessId.trim() || "creaone-native",
        providerId: "",
        modelId: "",
        modelSource: "default",
      };
      const engineChanged = chosenSpec.harnessId !== snap.defaultHarnessId
        || chosenSpec.providerId !== snap.defaultProviderId
        || chosenSpec.modelId !== snap.defaultModelId
        || chosenSpec.modelSource !== snap.defaultModelSource;
      if (engineChanged) {
        patch.defaultHarnessId = chosenSpec.harnessId;
        patch.defaultProviderId = chosenSpec.providerId;
        patch.defaultModelId = chosenSpec.modelId;
        patch.defaultModelSource = chosenSpec.modelSource;
      }
      if (ambientMemoryEnabled !== snap.ambientMemoryEnabled) patch.ambientMemoryEnabled = ambientMemoryEnabled;
      if (proactiveEnabled !== snap.proactiveEnabled) patch.proactiveEnabled = proactiveEnabled;
      if (memoryUpkeepEnabled !== snap.memoryUpkeepEnabled) patch.memoryUpkeepEnabled = memoryUpkeepEnabled;

      if (Object.keys(patch).length === 1) {
        onClose();
        return;
      }
      const updated = await apiClient.updateAssistantProfile(patch);
      pushToast("个人助手设置已保存");
      onSaved(updated);
      onClose();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存助手设置失败", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" role="presentation" onClick={(e) => {
      if (e.target === e.currentTarget) void requestClose();
    }}>
      <section className="pa-dialog" role="dialog" aria-modal="true" aria-label="个人助手设置">
        <header className="pa-dialog-head">
          <h3>助手设置 · {profile.name}</h3>
          <button type="button" className="pa-icon-btn" aria-label="关闭设置" onClick={() => void requestClose()}>
            <X size={16} />
          </button>
        </header>
        <form onSubmit={handleSave} className="pa-dialog-form">
          <div className="pa-dialog-body">
            <div className="pa-setting-group">
              <h4 className="pa-setting-group-title">基本信息</h4>
              <div className="pa-setting-rows">
                <label className="pa-setting-row">
                  <span className="pa-setting-label">
                    <strong>助手名称</strong>
                    <small>将在侧栏、主页与对话顶栏同步显示</small>
                  </span>
                  <span className="pa-setting-control">
                    <input className="pa-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
                  </span>
                </label>
                <label className="pa-setting-row is-stack">
                  <span className="pa-setting-label">
                    <strong>自我介绍与交流风格</strong>
                    <small>作为助手回复语气与协作偏好的简短说明</small>
                  </span>
                  <span className="pa-setting-control">
                    <textarea className="pa-textarea" rows={2} value={stylePrompt} onChange={(e) => setStylePrompt(e.target.value)} />
                  </span>
                </label>
              </div>
            </div>

            <div className="pa-setting-group">
              <h4 className="pa-setting-group-title">默认执行底座</h4>
              <div className="pa-setting-rows">
                <label className="pa-setting-row">
                  <span className="pa-setting-label">
                    <strong>默认引擎</strong>
                    <small>新话题未单独覆盖时使用的 Agent 引擎</small>
                  </span>
                  <span className="pa-setting-control">
                    <select
                      className="pa-select"
                      value={defaultHarnessId}
                      onChange={(e) => {
                        const nextHarness = e.target.value;
                        setDefaultHarnessId(nextHarness);
                        const nextChoices = buildAssistantModelChoices({ harnessId: nextHarness, harnesses, models, connections });
                        setDefaultModelValue(nextChoices[0]?.value ?? "");
                      }}
                    >
                      {harnessOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>{opt.label}</option>
                      ))}
                    </select>
                  </span>
                </label>
                <label className="pa-setting-row">
                  <span className="pa-setting-label">
                    <strong>默认模型与连接</strong>
                    <small>区分实际模型品牌与 CreaOne / Magpie 路由连接</small>
                  </span>
                  <span className="pa-setting-control">
                    <select className="pa-select" value={defaultModelValue} onChange={(e) => setDefaultModelValue(e.target.value)}>
                      {groupedModelChoices.map((group) => (
                        <optgroup key={group.group} label={group.group}>
                          {group.items.map((item) => (
                            <option key={item.value} value={item.value}>{item.label}</option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                    <span className="pa-engine-preview" aria-label="默认底座路由预览">
                      <AssistantSpecIcons
                        spec={selectedDefaultSpec}
                        harnesses={harnesses}
                        models={models}
                        connections={connections}
                        showProvider
                        size={13}
                      />
                      <span>{formatAssistantEngineDisplay(selectedDefaultSpec, { harnesses, models, connections })}</span>
                    </span>
                  </span>
                </label>
              </div>
            </div>

            <div className="pa-setting-group">
              <h4 className="pa-setting-group-title">权限与项目授权</h4>
              <div className="pa-setting-rows">
                <label className="pa-setting-row">
                  <span className="pa-setting-label">
                    <strong>权限上限</strong>
                    <small>约束助手执行与派发项目任务时的最大权限</small>
                  </span>
                  <span className="pa-setting-control">
                    <select className="pa-select" value={permissionCap} onChange={(e) => setPermissionCap(e.target.value as AssistantPermissionCap)}>
                      <option value="standard">标准审批（受工作空间与高风险门禁约束）</option>
                      <option value="read_only">只读保护（禁止修改与写入）</option>
                    </select>
                  </span>
                </label>
                <div className="pa-setting-row is-stack">
                  <span className="pa-setting-label">
                    <strong>已授权项目工作空间</strong>
                    <small>撤销后立即失效对应记忆缓存并暂停关联提醒</small>
                  </span>
                  {projectWorkspaces.length === 0 ? (
                    <small className="pa-muted">暂无可授权的项目工作空间。</small>
                  ) : (
                    <div className="pa-check-grid">
                      {projectWorkspaces.map((ws) => (
                        <label key={ws.id} className="pa-check-item" title={ws.name}>
                          <input
                            type="checkbox"
                            checked={authorizedIds.includes(ws.id)}
                            onChange={() => toggleWorkspace(ws.id)}
                          />
                          <span>{ws.name}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="pa-setting-group">
              <h4 className="pa-setting-group-title">记忆与自动化</h4>
              <div className="pa-setting-rows">
                <label className="pa-check-item">
                  <input type="checkbox" checked={ambientMemoryEnabled} onChange={(e) => setAmbientMemoryEnabled(e.target.checked)} />
                  <span>启用低摩擦隐式记忆（识别明确偏好时记入并提示撤销）</span>
                </label>
                <label className="pa-check-item">
                  <input type="checkbox" checked={proactiveEnabled} onChange={(e) => setProactiveEnabled(e.target.checked)} />
                  <span>启用主动发现待办（默认关闭，仅只读检查已授权范围）</span>
                </label>
                <label className="pa-check-item">
                  <input type="checkbox" checked={memoryUpkeepEnabled} onChange={(e) => setMemoryUpkeepEnabled(e.target.checked)} />
                  <span>启用定期整理记忆（按后台调度周期自动整理过期与重复记忆）</span>
                </label>
              </div>
            </div>
          </div>
          <footer className="pa-dialog-foot">
            <button type="button" className="btn btn-subtle" onClick={() => void requestClose()}>取消</button>
            <button type="submit" className="btn btn-accent" disabled={saving}>{saving ? "保存中…" : "保存设置"}</button>
          </footer>
        </form>
      </section>
    </div>
  );
}

function draftSchedulePreview(draft: AssistantActionDraft, timezone?: string) {
  const zone = typeof draft.payload.timezone === "string" ? draft.payload.timezone : timezone;
  if (!zone) return "等待加载时区";
  const raw = draft.payload.rule ?? { scheduleType: "daily", time: "09:00" };
  if (typeof raw !== "object") return "请核对计划规则";
  const rule = raw as Record<string, unknown>;
  const action = draft.draftKind === "watch" ? "检查" : "执行";
  if (rule.scheduleType === "once" && typeof rule.runAt === "string") {
    return Date.parse(rule.runAt) > Date.now()
      ? `预计${action} ${formatWatchNextDue(rule.runAt, zone)}` : "请核对执行时间";
  }
  if (rule.scheduleType === "interval" && typeof rule.everyMinutes === "number") {
    const start = typeof rule.startAt === "string" ? formatWatchNextDue(rule.startAt, zone) : "确认后";
    return `${start} · 每 ${rule.everyMinutes} 分钟${action}`;
  }
  const days = rule.weekdays;
  const frequency = rule.scheduleType === "daily" ? "每天" : rule.scheduleType === "weekdays" ? "工作日"
    : rule.scheduleType === "weekly" && Array.isArray(days) && days.length && days.every(day => Number.isInteger(day) && day >= 0 && day <= 6)
      ? "每周" + days.map(day => "日一二三四五六"[day]).join("、") : "";
  return frequency && typeof rule.time === "string" ? `${frequency} ${rule.time} ${action} · ${zone}` : "请核对计划规则";
}

/** 个人 Bot 单页主组件。 */
export function PersonalAssistantPage() {
  const workbench = useWorkbench();
  const costDisplay = useCostDisplay();
  const { workspaces, selectSession, setMainView, pushToast } = workbench;
  const harnesses = workbench.harnesses ?? [];
  const models = workbench.models ?? [];
  const connections = workbench.agentModelConnections ?? [];
  const formatSpec = (spec: AssistantEngineSpec | null | undefined) =>
    formatAssistantEngineDisplay(spec, { harnesses, models, connections });
  const [profile, setProfile] = useState<AssistantProfile | null>(null);
  const [usage, setUsage] = useState<AssistantUsageSummary | null>(null);
  const [topics, setTopics] = useState<AssistantTopic[]>([]);
  const [memories, setMemories] = useState<AssistantMemory[]>([]);
  const [watches, setWatches] = useState<AssistantWatch[]>([]);
  const [drafts, setDrafts] = useState<AssistantActionDraft[]>([]);
  const [taskById, setTaskById] = useState<Record<string, ProjectTask>>({});
  const [taskErrorById, setTaskErrorById] = useState<Record<string, boolean>>({});
  const [visibleTaskCount, setVisibleTaskCount] = useState(24);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [localTab, setLocalTab] = useState<AssistantTab>(workbench.assistantActiveTab ?? "topics");
  const tab = workbench.assistantActiveTab ?? localTab;
  const setTab = useCallback((next: AssistantTab) => {
    setLocalTab(next);
    workbench.setAssistantActiveTab?.(next);
  }, [workbench]);
  const paTabsRef = useRef<HTMLDivElement>(null);
  const paIndicator = useSlidingIndicator(
    paTabsRef,
    '[aria-selected="true"]',
    [tab, topics.length, memories.length, watches.length],
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleteMemoryTarget, setDeleteMemoryTarget] = useState<AssistantMemory | null>(null);
  const [deletingMemory, setDeletingMemory] = useState(false);
  const [memoryQuery, setMemoryQuery] = useState("");
  const [editingMemory, setEditingMemory] = useState<{ id: string; title: string; content: string; kind: AssistantMemoryKind; revision: number } | null>(null);
  const [newMemoryTitle, setNewMemoryTitle] = useState("");
  const [newMemoryContent, setNewMemoryContent] = useState("");
  const [newMemoryKind, setNewMemoryKind] = useState<AssistantMemoryKind>("rule");
  const [newMemoryScope, setNewMemoryScope] = useState("personal");
  const [newTopicTitle, setNewTopicTitle] = useState("");
  const [newTopicWorkspaceId, setNewTopicWorkspaceId] = useState("");
  const [selectedDraftWorkspace, setSelectedDraftWorkspace] = useState<Record<string, string>>({});
  const editingMemoryBaselineRef = useRef<{ title: string; content: string; kind: AssistantMemoryKind } | null>(null);
  const editingMemoryDirty = Boolean(
    editingMemory && editingMemoryBaselineRef.current && (
      editingMemory.title !== editingMemoryBaselineRef.current.title ||
      editingMemory.content !== editingMemoryBaselineRef.current.content ||
      editingMemory.kind !== editingMemoryBaselineRef.current.kind
    ),
  );
  const pageDraftsDirty = Boolean(newMemoryTitle.trim() || newMemoryContent.trim() || newTopicTitle.trim());
  useUnsavedChangesGuard(pageDraftsDirty, "助手记忆或话题草稿", "assistant-page");
  const confirmEditMemoryLeave = useUnsavedChangesGuard(editingMemoryDirty, "助手记忆编辑", "assistant-page");
  const beginEditMemory = async (memory: { id: string; title: string; content: string; kind: AssistantMemoryKind; revision: number }) => {
    if (editingMemoryDirty && !(await confirmEditMemoryLeave())) return;
    editingMemoryBaselineRef.current = { title: memory.title, content: memory.content, kind: memory.kind };
    setEditingMemory(memory);
  };
  const requestAssistantTab = async (next: typeof tab) => {
    if (next === tab) return;
    if (!(await confirmDiscardUnsavedChanges("assistant-page"))) return;
    editingMemoryBaselineRef.current = null;
    setEditingMemory(null);
    setNewMemoryTitle("");
    setNewMemoryContent("");
    setNewTopicTitle("");
    setTab(next);
  };
  const refreshTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  // G07：严格分离全页刷新版本（loadAllSeqRef）与单任务刷新版本（taskSeqRef / taskVersionByIdRef），避免单任务事件吞掉全页新草案。
  const loadAllSeqRef = useRef(0);
  const taskSeqRef = useRef(0);
  const taskVersionByIdRef = useRef<Record<string, number>>({});
  const trackedTaskIdsRef = useRef<Set<string>>(new Set());
  const visibleTaskCountRef = useRef(24);
  visibleTaskCountRef.current = visibleTaskCount;
  // G07：全页批量拉取与单任务事件共享同一有界请求队列（全局并发 <= 4，同 ID 去重 + 在飞重触发合并）。
  const taskQueueRef = useRef<string[]>([]);
  const taskQueuedSetRef = useRef<Set<string>>(new Set());
  const taskInFlightIdsRef = useRef<Set<string>>(new Set());
  const taskRerunSetRef = useRef<Set<string>>(new Set());
  const taskInFlightCountRef = useRef(0);
  const memorySearchSeqRef = useRef(0);
  const memoryQueryRef = useRef(memoryQuery);
  memoryQueryRef.current = memoryQuery;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const workspaceMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces]);

  const loadMemoriesOnly = useCallback(async (query: string) => {
    const requestedQuery = query;
    const seq = ++memorySearchSeqRef.current;
    try {
      const ms = await apiClient.assistantMemories(requestedQuery ? { q: requestedQuery } : {});
      // H09：仅在序号最新且查询词仍一致时回写，防止旧搜索或旧全页刷新覆盖当前筛选结果。
      if (!mountedRef.current || seq !== memorySearchSeqRef.current || memoryQueryRef.current !== requestedQuery) return;
      setMemories(ms);
    } catch (error) {
      if (!mountedRef.current || seq !== memorySearchSeqRef.current || memoryQueryRef.current !== requestedQuery) return;
      pushToast(error instanceof Error ? error.message : "检索记忆失败", "error");
    }
  }, [pushToast]);

  // G07：统一有界并发任务详情队列（并发 <= 4，同 ID 去重，失败标记刷新失败但保留既有状态供提示）。
  const drainTaskQueue = useCallback(() => {
    if (typeof apiClient.projectTask !== "function") return;
    const maxConcurrency = 4;
    while (taskInFlightCountRef.current < maxConcurrency && taskQueueRef.current.length > 0) {
      const taskId = taskQueueRef.current.shift()!;
      taskQueuedSetRef.current.delete(taskId);
      if (taskInFlightIdsRef.current.has(taskId)) {
        taskRerunSetRef.current.add(taskId);
        continue;
      }
      const seq = ++taskSeqRef.current;
      taskVersionByIdRef.current[taskId] = seq;
      taskInFlightIdsRef.current.add(taskId);
      taskInFlightCountRef.current += 1;
      void (async () => {
        try {
          const detail = await apiClient.projectTask(taskId);
          if (!mountedRef.current || seq < (taskVersionByIdRef.current[taskId] ?? 0)) return;
          if (detail) {
            setTaskById((prev) => ({ ...prev, [taskId]: detail }));
            setTaskErrorById((prev) => {
              if (!prev[taskId]) return prev;
              const next = { ...prev };
              delete next[taskId];
              return next;
            });
          } else {
            setTaskErrorById((prev) => ({ ...prev, [taskId]: true }));
          }
        } catch {
          if (!mountedRef.current || seq < (taskVersionByIdRef.current[taskId] ?? 0)) return;
          setTaskErrorById((prev) => ({ ...prev, [taskId]: true }));
        } finally {
          taskInFlightIdsRef.current.delete(taskId);
          taskInFlightCountRef.current = Math.max(0, taskInFlightCountRef.current - 1);
          if (taskRerunSetRef.current.delete(taskId) && !taskQueuedSetRef.current.has(taskId)) {
            taskQueuedSetRef.current.add(taskId);
            taskQueueRef.current.push(taskId);
          }
          if (mountedRef.current) drainTaskQueue();
        }
      })();
    }
  }, []);

  const enqueueTaskFetch = useCallback((taskIds: string[]) => {
    if (typeof apiClient.projectTask !== "function") return;
    let enqueued = false;
    for (const id of taskIds) {
      if (!id) continue;
      if (taskInFlightIdsRef.current.has(id)) {
        taskRerunSetRef.current.add(id);
        continue;
      }
      if (taskQueuedSetRef.current.has(id)) continue;
      taskQueuedSetRef.current.add(id);
      taskQueueRef.current.push(id);
      enqueued = true;
    }
    if (enqueued) drainTaskQueue();
  }, [drainTaskQueue]);

  const loadAll = useCallback(async () => {
    const seq = ++loadAllSeqRef.current;
    // I09：记忆列表独立并发请求并结算，绝不因用量等其他面板接口失败而丢弃成功的记忆搜索结果。
    void loadMemoriesOnly(memoryQueryRef.current);
    try {
      const [p, u, ts, ws, ds] = await Promise.all([
        apiClient.assistantProfile(),
        apiClient.assistantUsage(),
        apiClient.assistantTopics(),
        apiClient.assistantWatches(),
        apiClient.assistantDrafts(),
      ]);
      if (!mountedRef.current || seq !== loadAllSeqRef.current) return;
      setProfile(p);
      setUsage(u);
      setTopics(ts);
      setWatches(ws);
      setDrafts(ds);
      setLoadError(null);
      setInitialLoading(false);
      // G07：trackedTaskIdsRef 保留全部关联任务 ID，首次仅按当前可见页（默认 24）入队拉取，支持“加载更多”。
      const taskIds = [...new Set(
        ds
          .filter((d) => d.status === "confirmed" && d.resultEntityKind === "project_task" && d.resultEntityId)
          .map((d) => d.resultEntityId!),
      )];
      trackedTaskIdsRef.current = new Set(taskIds);
      if (taskIds.length === 0) {
        setTaskById({});
        setTaskErrorById({});
      } else {
        enqueueTaskFetch(taskIds.slice(0, visibleTaskCountRef.current));
      }
    } catch (error) {
      if (!mountedRef.current || seq !== loadAllSeqRef.current) return;
      const msg = error instanceof Error ? error.message : "读取个人助手数据失败";
      setLoadError(msg);
      setInitialLoading(false);
      pushToast(msg, "error");
    }
  }, [pushToast, enqueueTaskFetch, loadMemoriesOnly]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // P2：记忆搜索独立防抖与乱序保护，不再随每次输入重拉六类数据或重建 SSE 订阅。
  const firstSearchMountRef = useRef(true);
  useEffect(() => {
    if (firstSearchMountRef.current) {
      firstSearchMountRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      void loadMemoriesOnly(memoryQuery);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [memoryQuery, loadMemoriesOnly]);

  useEffect(() => {
    const onSwitchTab = (event: Event) => {
      const target = (event as CustomEvent<{ tab?: AssistantTab }>).detail?.tab;
      if (target === "topics" || target === "memory" || target === "watches" || target === "drafts") {
        setTab(target);
      }
    };
    window.addEventListener("creaone:assistant-tab", onSwitchTab);
    return () => window.removeEventListener("creaone:assistant-tab", onSwitchTab);
  }, [setTab]);

  // 订阅全局 SSE assistant_updated，防抖刷新避免抖动，并在重连后兜底刷新一次。
  useEffect(() => {
    const handleOpen = createLiveOpenHandler(() => {
      void loadAll();
    });
    const unsubscribe = apiClient.subscribeSessionStream(null, {
      onOpen: handleOpen,
      onAssistantUpdated: () => {
        if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = window.setTimeout(() => {
          refreshTimerRef.current = null;
          void loadAll();
        }, 180);
      },
      // F07/G07：订阅关联项目任务事件，走统一有界并发队列精准刷新，不递增全页版本号。
      onProjectControlUpdated: (event) => {
        const targetTaskId = event?.taskId || (event?.entity === "task" ? event.id : "");
        if (targetTaskId && trackedTaskIdsRef.current.has(targetTaskId)) {
          enqueueTaskFetch([targetTaskId]);
        }
      },
    });
    return () => {
      unsubscribe();
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, [loadAll, enqueueTaskFetch]);

  const homeTopic = topics.find(topic => topic.topicKind === "home");
  const openTopic = async (sessionId: string) => {
    await selectSession(sessionId);
    setMainView("chat");
  };

  const handleCreateTopic = async () => {
    try {
      const created = await apiClient.createAssistantTopic({
        title: newTopicTitle.trim() || "新话题",
        workspaceId: newTopicWorkspaceId || null,
      });
      setNewTopicTitle("");
      setNewTopicWorkspaceId("");
      await loadAll();
      await openTopic(created.sessionId);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "创建话题失败", "error");
    }
  };

  const handleClearEngine = async (sessionId: string) => {
    try {
      await apiClient.clearAssistantTopicEngine(sessionId);
      pushToast("已清除临时覆盖与待生效切换，恢复助手默认底座");
      await loadAll();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "恢复默认底座失败", "error");
    }
  };

  const handleAddMemory = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!newMemoryTitle.trim() || !newMemoryContent.trim()) {
      pushToast("请填写记忆标题与内容", "error");
      return;
    }
    try {
      await apiClient.createAssistantMemory({
        kind: newMemoryKind,
        scope: newMemoryScope,
        title: newMemoryTitle.trim(),
        content: newMemoryContent.trim(),
        pinned: false,
        confidence: 1,
      });
      setNewMemoryTitle("");
      setNewMemoryContent("");
      pushToast("记忆已保存");
      await loadAll();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "新增记忆失败", "error");
    }
  };

  const handleSaveEditMemory = async () => {
    if (!editingMemory) return;
    if (!editingMemory.title.trim() || !editingMemory.content.trim()) {
      pushToast("记忆标题与内容不能为空", "error");
      return;
    }
    try {
      await apiClient.updateAssistantMemory(editingMemory.id, {
        expectedRevision: editingMemory.revision,
        kind: editingMemory.kind,
        title: editingMemory.title.trim(),
        content: editingMemory.content.trim(),
      });
      editingMemoryBaselineRef.current = null;
      setEditingMemory(null);
      pushToast("记忆已更新");
      await loadMemoriesOnly(memoryQuery);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新记忆失败，请刷新核对版本", "error");
    }
  };

  const deleteMemory = async () => {
    if (!deleteMemoryTarget || deletingMemory) return;
    setDeletingMemory(true);
    try {
      await apiClient.deleteAssistantMemory(deleteMemoryTarget.id);
      setDeleteMemoryTarget(null);
      pushToast("记忆已删除，后续轮次不再注入");
      await loadMemoriesOnly(memoryQuery);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "删除记忆失败，原记录未改动", "error");
    } finally {
      setDeletingMemory(false);
    }
  };

  const locateProjectTask = (taskId: string) => {
    rememberTaskFocus(taskId);
    window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId } }));
    setMainView("tasks");
  };

  const draftLock = useRef(false);
  const [processingDraft, setProcessingDraft] = useState<string | null>(null);
  const processDraft = async (draft: AssistantActionDraft, action: (draft: AssistantActionDraft) => Promise<void>) => {
    if (draftLock.current) return;
    draftLock.current = true;
    setProcessingDraft(draft.id);
    try {
      await action(draft);
    } finally {
      draftLock.current = false;
      setProcessingDraft(null);
    }
  };

  const handleConfirmDraft = async (draft: AssistantActionDraft) => {
    // P1-08：与聊天内联卡片保持一致，使用 ?? 而不是 ||，显式清空不得回退原项目。
    const wsId = (selectedDraftWorkspace[draft.id] ?? draft.workspaceId ?? "").trim() || null;
    if (draft.draftKind === "project_task" && !wsId) {
      pushToast("请先显式选定目标项目（系统不会默认选择第一个已授权项目）", "error");
      return;
    }
    if (wsId && profile && !profile.authorizedWorkspaceIds.includes(wsId)) {
      pushToast("所选项目已不在当前授权列表中，请重新选择", "error");
      return;
    }
    try {
      const res = await apiClient.confirmAssistantDraft(draft.id, {
        expectedRevision: draft.revision,
        workspaceId: wsId,
      });
      if (res.duplicate && res.taskId && draft.draftKind === "project_task") {
        pushToast("该草案已处理，已定位到原有任务", "info");
        locateProjectTask(res.taskId);
        return;
      }
      pushToast(res.duplicate
        ? "该草案已处理（幂等保护，未重复执行）"
        : draft.draftKind === "project_task" ? "已确认并启动" : "提醒计划已确认并保存");
      await loadAll();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "确认草案失败", "error");
    }
  };

  const handleCancelDraft = async (draft: AssistantActionDraft) => {
    try {
      await apiClient.cancelAssistantDraft(draft.id, draft.revision);
      pushToast("已取消草案");
      await loadAll();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "取消草案失败", "error");
    }
  };

  const pendingDraftCount = drafts.filter((d) => d.status === "pending").length;
  const authorizedWorkspaces = (profile?.authorizedWorkspaceIds ?? [])
    .map((id) => ({ id, name: workspaceMap.get(id) ?? id }));
  const affectedTopics = deleteMemoryTarget
    ? topicsAffectedByMemory(deleteMemoryTarget, topics)
    : [];
  const defaultSpec: AssistantEngineSpec | null = profile
    ? {
        harnessId: profile.defaultHarnessId,
        providerId: profile.defaultProviderId,
        modelId: profile.defaultModelId,
        modelSource: profile.defaultModelSource,
      }
    : null;

  return (
    <section className="pa-page" aria-label="个人助手">
      <header className="pa-page-head">
        <div className="pa-head-identity">
          <span className="pa-avatar-lg" aria-hidden="true">
            <Bot size={20} />
          </span>
          <div className="pa-head-meta">
            <div className="pa-head-title-row">
              <h2>{profile?.name ?? "我的 Bot"}</h2>
              {defaultSpec && (
                <span className="pa-engine-chip" title={`默认底座：${formatSpec(defaultSpec)}`}>
                  <AssistantSpecIcons
                    spec={defaultSpec}
                    harnesses={harnesses}
                    models={models}
                    connections={connections}
                    size={12}
                  />
                  <span>{formatSpec(defaultSpec)}</span>
                </span>
              )}
            </div>
            <p className="pa-head-desc" title={profile?.stylePrompt || "长期个人助手"}>
              {profile?.stylePrompt || "长期个人助手"}
            </p>
          </div>
        </div>
        <div className="pa-head-actions">
          <button type="button" className="btn btn-subtle" onClick={() => setSettingsOpen(true)}>
            <ShieldCheck size={14} aria-hidden="true" />
            授权 {profile?.authorizedWorkspaceIds.length ?? 0} 个项目 · {profile?.permissionCap === "read_only" ? "只读" : "标准"}
          </button>
          <button type="button" className="btn btn-accent" onClick={() => setSettingsOpen(true)}>
            <Settings2 size={14} aria-hidden="true" />
            助手设置
          </button>
        </div>
      </header>

      {usage && (
        <div className="pa-usage-strip" aria-label="今日用量统计">
          <span>今日 Token：<strong>{usage.totalTokens}</strong></span>
          <span>调用：<strong>{usage.calls}</strong></span>
          <span>主动任务：<strong>{usage.proactiveRuns}</strong></span>
          {hasCostSummaryData(usage.costSummary)
            ? (
              <span>
                估算费用：<strong>{formatMultiCurrencyCostSummary(usage.costSummary, costDisplay)}</strong>
              </span>
            )
            : usage.costIncomplete
              ? (
                <span>
                  {(usage.knownCostUsd ?? 0) > 0
                    ? `已知成本：≥ ${formatDisplayAmount(usage.knownCostUsd ?? 0, "USD", costDisplay)}（部分未知）`
                    : "费用未知（部分调用未计价）"}
                </span>
              )
              : usage.costUsd !== null && (
                <span>
                  估算费用：<strong>{formatDisplayAmount(usage.costUsd, "USD", costDisplay)}</strong>
                </span>
              )}
        </div>
      )}

      <div ref={paTabsRef} className="pa-tabs crea-sliding-tabs" onKeyDown={focusAdjacentButton} role="tablist" aria-label="个人助手空间">
        <span
          className={`crea-sliding-indicator${paIndicator.ready ? " is-ready" : ""}${!paIndicator.visible ? " is-hidden" : ""}`}
          aria-hidden="true"
          style={{
            "--indicator-x": `${paIndicator.left}px`,
            "--indicator-w": `${paIndicator.width}px`,
          } as React.CSSProperties}
        />
        <button type="button" role="tab" className="pa-tab" aria-selected={tab === "topics"} tabIndex={tab === "topics" ? 0 : -1} onClick={() => void requestAssistantTab("topics")}>
          <MessageSquare size={14} aria-hidden="true" /> 话题与底座 ({topics.length})
        </button>
        <button type="button" role="tab" className="pa-tab" aria-selected={tab === "memory"} tabIndex={tab === "memory" ? 0 : -1} onClick={() => void requestAssistantTab("memory")}>
          <Sparkles size={14} aria-hidden="true" /> 记忆 ({memories.length})
        </button>
        <button type="button" role="tab" className="pa-tab" aria-selected={tab === "watches"} tabIndex={tab === "watches" ? 0 : -1} onClick={() => void requestAssistantTab("watches")}>
          <Clock3 size={14} aria-hidden="true" /> 跟进与提醒 ({watches.length})
        </button>
        <button type="button" role="tab" className="pa-tab" aria-selected={tab === "drafts"} tabIndex={tab === "drafts" ? 0 : -1} onClick={() => void requestAssistantTab("drafts")}>
          <CheckCircle2 size={14} aria-hidden="true" /> 活动与待确认 {pendingDraftCount > 0 ? <span className="pa-tab-badge">({pendingDraftCount})</span> : ""}
        </button>
      </div>

      <div className="pa-page-scroll">
        <div className="pa-page-inner">
          {initialLoading && !profile ? (
            <div className="pa-state-box" role="status">正在加载个人助手数据…</div>
          ) : loadError && !profile ? (
            <div className="pa-state-box is-error" role="alert">
              <span>读取个人助手失败：{loadError}</span>
              <button
                type="button"
                className="btn btn-subtle"
                onClick={() => {
                  setInitialLoading(true);
                  setLoadError(null);
                  void loadAll();
                }}
              >
                <RotateCcw size={13} aria-hidden="true" /> 重试
              </button>
            </div>
          ) : (
            <>
              {tab === "topics" && (
                <div className="pa-section">
                  <div className="pa-toolbar">
                    <input
                      className="pa-input pa-grow"
                      value={newTopicTitle}
                      onChange={(e) => setNewTopicTitle(e.target.value)}
                      placeholder="新话题标题…"
                    />
                    <select
                      className="pa-select"
                      value={newTopicWorkspaceId}
                      onChange={(e) => setNewTopicWorkspaceId(e.target.value)}
                    >
                      <option value="">不绑定项目（仅个人记忆）</option>
                      {authorizedWorkspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>绑定：{ws.name}</option>
                      ))}
                    </select>
                    <button type="button" className="btn btn-accent" onClick={() => void handleCreateTopic()}>
                      <Plus size={14} aria-hidden="true" /> 新建话题
                    </button>
                  </div>

                  {topics.length === 0 ? (
                    <p className="pa-empty">暂无话题。点击右上角「新建话题」开始对话。</p>
                  ) : (
                    <div className="pa-list">
                      {topics.map((topic) => {
                        const nextSpec = topic.nextEngine ?? topic.queuedEngine ?? topic.overrideEngine ?? defaultSpec;
                        const runningSpec = topic.runningEngine ?? null;
                        const lastSpec = topic.lastExecutedEngine ?? null;
                        const primarySpec = runningSpec
                          ? runningSpec
                          : topic.queuedEngine
                            ? (lastSpec ?? topic.overrideEngine ?? defaultSpec)
                            : lastSpec && !isSameAssistantEngineSpec(lastSpec, nextSpec)
                              ? lastSpec
                              : nextSpec;
                        const primaryText = runningSpec
                          ? `运行中：${formatSpec(runningSpec)}`
                          : topic.queuedEngine
                            ? `当前：${formatSpec(lastSpec ?? topic.overrideEngine ?? defaultSpec)}`
                            : lastSpec && !isSameAssistantEngineSpec(lastSpec, nextSpec)
                              ? `上次运行：${formatSpec(lastSpec)}`
                              : `下一轮：${formatSpec(nextSpec)}`;
                        const secondaryText = runningSpec
                          ? (nextSpec && !isSameAssistantEngineSpec(runningSpec, nextSpec) ? `下一轮：${formatSpec(nextSpec)}` : null)
                          : topic.queuedEngine
                            ? `待生效：${formatSpec(topic.queuedEngine)}`
                            : lastSpec && !isSameAssistantEngineSpec(lastSpec, nextSpec)
                              ? `下一轮：${formatSpec(nextSpec)}`
                              : null;
                        return (
                          <div key={topic.sessionId} className="pa-row">
                            <div className="pa-row-main">
                              <div className="pa-row-title">
                                <strong>{topic.title || "未命名话题"}</strong>
                                {topic.topicKind === "home" && (
                                  <span className="pa-badge is-accent">主对话</span>
                                )}
                                {runningSpec && (
                                  <span className="pa-badge is-green">运行中</span>
                                )}
                              </div>
                              <div className="pa-row-sub">
                                <span className="pa-engine-inline">
                                  <AssistantSpecIcons
                                    spec={primarySpec}
                                    harnesses={harnesses}
                                    models={models}
                                    connections={connections}
                                    size={12}
                                  />
                                  <span>{primaryText}</span>
                                </span>
                                {secondaryText && (
                                  <span className="pa-row-accent">{secondaryText}</span>
                                )}
                                <span>
                                  {topic.workspaceId ? `项目：${workspaceMap.get(topic.workspaceId) ?? topic.workspaceId}` : "仅个人记忆"}
                                </span>
                              </div>
                            </div>
                            <div className="pa-row-actions">
                              {(topic.overrideEngine || topic.queuedEngine) && (
                                <button type="button" className="btn btn-subtle" onClick={() => void handleClearEngine(topic.sessionId)}>
                                  <RotateCcw size={13} aria-hidden="true" /> 恢复助手默认
                                </button>
                              )}
                              <button type="button" className="btn btn-subtle" onClick={() => void openTopic(topic.sessionId)}>
                                进入对话
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {tab === "memory" && (
                <div className="pa-section">
                  <div className="pa-toolbar">
                    <input
                      className="pa-input pa-grow"
                      value={memoryQuery}
                      onChange={(e) => setMemoryQuery(e.target.value)}
                      placeholder="搜索记忆…"
                    />
                  </div>
                  <form onSubmit={handleAddMemory} className="pa-memory-form">
                    <div className="pa-toolbar">
                      <select className="pa-select" value={newMemoryKind} onChange={(e) => setNewMemoryKind(e.target.value as AssistantMemoryKind)}>
                        <option value="rule">规则</option>
                        <option value="fact">事实</option>
                        <option value="experience">项目经验</option>
                      </select>
                      <select className="pa-select" value={newMemoryScope} onChange={(e) => setNewMemoryScope(e.target.value)}>
                        <option value="personal">个人（跨话题共享）</option>
                        {authorizedWorkspaces.map((ws) => (
                          <option key={ws.id} value={ws.id}>项目：{ws.name}</option>
                        ))}
                      </select>
                      <input className="pa-input" value={newMemoryTitle} onChange={(e) => setNewMemoryTitle(e.target.value)} placeholder="标题" />
                      <input className="pa-input pa-grow" value={newMemoryContent} onChange={(e) => setNewMemoryContent(e.target.value)} placeholder="内容（自动拦截密钥）" />
                      <button type="submit" className="btn btn-accent">
                        <Plus size={14} aria-hidden="true" /> 添加
                      </button>
                    </div>
                  </form>
                  {memories.length === 0 ? (
                    <p className="pa-empty">暂无匹配记忆。</p>
                  ) : (
                    <div className="pa-list">
                      {memories.map((mem) => {
                        const isEditing = editingMemory?.id === mem.id;
                        return (
                          <div key={mem.id} className={`pa-row ${isEditing ? "pa-row-stack" : ""}`}>
                            {isEditing ? (
                              <div className="pa-memory-editor">
                                <div className="pa-toolbar">
                                  <select
                                    className="pa-select"
                                    aria-label="编辑记忆类型"
                                    value={editingMemory.kind}
                                    onChange={(e) => setEditingMemory({ ...editingMemory, kind: e.target.value as AssistantMemoryKind })}
                                  >
                                    <option value="rule">规则</option>
                                    <option value="fact">事实</option>
                                    <option value="experience">项目经验</option>
                                  </select>
                                  <input
                                    className="pa-input pa-grow"
                                    aria-label="编辑记忆标题"
                                    value={editingMemory.title}
                                    onChange={(e) => setEditingMemory({ ...editingMemory, title: e.target.value })}
                                  />
                                </div>
                                <textarea
                                  className="pa-textarea"
                                  aria-label="编辑记忆内容"
                                  rows={2}
                                  value={editingMemory.content}
                                  onChange={(e) => setEditingMemory({ ...editingMemory, content: e.target.value })}
                                />
                                <div className="pa-row-actions">
                                  <button type="button" className="btn btn-accent" onClick={() => void handleSaveEditMemory()}>保存</button>
                                  <button
                                    type="button"
                                    className="btn btn-subtle"
                                    onClick={() => void confirmEditMemoryLeave().then(confirmed => {
                                      if (!confirmed) return;
                                      editingMemoryBaselineRef.current = null;
                                      setEditingMemory(null);
                                    })}
                                  >取消</button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <div className="pa-row-main">
                                  <div className="pa-row-title">
                                    <strong>{mem.title}</strong>
                                    {mem.pinned && <span className="pa-badge is-accent">已固定</span>}
                                    <span className="pa-badge">{memoryKindLabelMap[mem.kind] ?? mem.kind}</span>
                                  </div>
                                  <div className="pa-row-body">{mem.content}</div>
                                  <div className="pa-row-sub">
                                    <span>{mem.scope === "personal" ? "个人" : `项目：${workspaceMap.get(mem.scope) ?? mem.scope}`}</span>
                                    <span>v{mem.revision}</span>
                                  </div>
                                </div>
                                <div className="pa-row-actions">
                                  <button
                                    type="button"
                                    className="btn btn-subtle"
                                    onClick={() => void beginEditMemory(mem)}
                                  >
                                    编辑
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-subtle"
                                    onClick={() => void apiClient.updateAssistantMemory(mem.id, { pinned: !mem.pinned, expectedRevision: mem.revision }).then(() => loadMemoriesOnly(memoryQuery)).catch((err) => pushToast(err instanceof Error ? err.message : "固定状态更新失败", "error"))}
                                  >
                                    <Pin size={13} aria-hidden="true" /> {mem.pinned ? "取消固定" : "固定"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-subtle"
                                    onClick={() => setDeleteMemoryTarget(mem)}
                                  >
                                    <Trash2 size={13} aria-hidden="true" /> 删除
                                  </button>
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {tab === "watches" && (
                <div className="pa-section">
                  {watches.length === 0 ? (
                    <div className="pa-empty">
                      <p>暂无提醒或条件守望计划。在对话中直接说“下一版发布后提醒我”即可创建。</p>
                      {homeTopic && <button type="button" className="btn btn-subtle"
                        onClick={() => void openTopic(homeTopic.sessionId)}>进入主对话</button>}
                    </div>
                  ) : (
                    <div className="pa-list">
                      {watches.map((w) => {
                        const statusLabel = resolveWatchStatusLabel(w, profile?.proactiveEnabled ?? true);
                        const formattedDue = formatWatchNextDue(w.nextDueAt, w.timezone);
                        return (
                          <div key={w.id} className="pa-row">
                            <div className="pa-row-main">
                              <div className="pa-row-title">
                                <strong>{w.title}</strong>
                                <span className={`pa-badge ${resolveWatchBadgeTone(statusLabel)}`}>{statusLabel}</span>
                              </div>
                              <div className="pa-row-body">{w.prompt}</div>
                              <div className="pa-row-sub">
                                <span>{formattedDue ? `下次执行：${formattedDue}` : "待调度"}</span>
                                <span>{w.kind === "watch" ? "条件守望" : "周期计划"}</span>
                              </div>
                              <details className="pa-watch-details">
                                <summary>详情</summary>
                                <div className="pa-watch-details-body">
                                  <span>检查模式：{w.checkMode === "lightweight_probe" ? "轻量探针" : "完整轮次"}</span>
                                  <span>停止策略：{w.stopPolicy}</span>
                                  <span>游标代次：{w.cursorGeneration}</span>
                                </div>
                              </details>
                            </div>
                            <div className="pa-row-actions">
                              <button
                                type="button"
                                className="btn btn-subtle"
                                onClick={() => void apiClient.updateAssistantWatch(w.id, {
                                  enabled: !w.enabled,
                                  expectedRevision: w.revision,
                                }).then(async () => {
                                  pushToast(w.enabled ? "已暂停该提醒，上次结果已保留" : "已恢复该提醒");
                                  await loadAll();
                                }).catch(error => pushToast(
                                  error instanceof Error ? error.message : "更新提醒状态失败，原状态未改动",
                                  "error",
                                ))}
                              >
                                {w.enabled ? "暂停" : "启用"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-subtle"
                                onClick={() => void apiClient.deleteAssistantWatch(w.id).then(loadAll)}
                              >
                                删除
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {tab === "drafts" && (() => {
                const pendingDrafts = drafts.filter((d) => d.status === "pending");
                const confirmedTaskDrafts = drafts.filter((d) => d.status === "confirmed" && d.resultEntityKind === "project_task");
                const deliveredWatches = watches.filter((w) => Boolean(w.lastResult));
                const activeWatches = watches.filter((w) => w.enabled);
                const historicalDrafts = drafts.filter((d) => d.status !== "pending" && d.resultEntityKind !== "project_task");
                return (
                  <div className="pa-page-inner">
                    <section className="pa-section" aria-label="待确认草案">
                      <h4 className="pa-section-title">待确认草案（{pendingDrafts.length}）</h4>
                      {pendingDrafts.length === 0 ? (
                        <p className="pa-empty">暂无待确认草案。</p>
                      ) : (
                        <div className="pa-list">
                          {pendingDrafts.map((d) => {
                            const taskPreview = d.draftKind === "project_task"
                              ? assistantTaskDraftPreview(d.payload)
                              : null;
                            return <div key={d.id} className="pa-row pa-row-stack">
                              <div className="pa-draft-meta">
                                <div className="pa-row-title">
                                  <strong>{d.title}</strong>
                                  <span className="pa-badge is-accent">待确认</span>
                                </div>
                                <span className="pa-muted">{processingDraft === d.id ? "处理中…" : d.draftKind === "project_task" ? "确认后交办到所选项目" : "确认后启用提醒"}</span>
                              </div>
                              <div className="pa-row-body">{d.summary}</div>
                              {d.draftKind !== "project_task" && <div className="pa-row-sub">
                                {draftSchedulePreview(d, profile?.timezone)}
                              </div>}
                              {taskPreview?.description && (
                                <div className="pa-draft-description">{taskPreview.description}</div>
                              )}
                              {taskPreview && taskPreview.criteria.length > 0 && (
                                <ol className="pa-draft-criteria" aria-label="待确认验收条件">
                                  {taskPreview.criteria.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}
                                </ol>
                              )}
                              <div className="pa-row-sub">
                                <details><summary>草案详情</summary>版本 {d.revision} · 幂等键：{d.idempotencyKey}</details>
                              </div>
                              <div className="pa-toolbar">
                                {d.draftKind === "project_task" && (
                                  <select
                                    className="pa-select"
                                    disabled={Boolean(processingDraft)}
                                    value={selectedDraftWorkspace[d.id] ?? d.workspaceId ?? ""}
                                    onChange={(e) => setSelectedDraftWorkspace((prev) => ({ ...prev, [d.id]: e.target.value }))}
                                    aria-label="选择目标项目"
                                  >
                                    <option value="">请选择目标项目…</option>
                                    {authorizedWorkspaces.map((ws) => (
                                      <option key={ws.id} value={ws.id}>{ws.name}</option>
                                    ))}
                                  </select>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-accent"
                                  disabled={Boolean(processingDraft) || (d.draftKind === "project_task" && !(selectedDraftWorkspace[d.id] ?? d.workspaceId ?? "").trim())}
                                  onClick={() => void processDraft(d, handleConfirmDraft)}
                                >
                                  {d.draftKind === "project_task" ? "确认并执行" : "确认并启用"}
                                </button>
                                <button type="button" className="btn btn-subtle" disabled={Boolean(processingDraft)} onClick={() => void processDraft(d, handleCancelDraft)}>
                                  取消
                                </button>
                              </div>
                            </div>;
                          })}
                        </div>
                      )}
                    </section>

                    <section className="pa-section" aria-label="已确认与交办任务">
                      <h4 className="pa-section-title">已确认与交办任务（{confirmedTaskDrafts.length}）</h4>
                      {confirmedTaskDrafts.length === 0 ? (
                        <p className="pa-empty">暂无已交办的项目任务记录。</p>
                      ) : (
                        <>
                          <div className="pa-list">
                            {confirmedTaskDrafts.slice(0, visibleTaskCount).map((d) => {
                              const taskId = d.resultEntityId ?? "";
                              const task = taskId ? taskById[taskId] : undefined;
                              const loadFailed = Boolean(taskId && taskErrorById[taskId]);
                              const statusLabel = task
                                ? `${taskStatusLabelMap[task.status] ?? task.status}${loadFailed ? "（刷新失败，可能过期）" : ""}`
                                : loadFailed
                                  ? "状态未知"
                                  : "加载中…";
                              return (
                                <div key={d.id} className="pa-row pa-row-stack">
                                  <div className="pa-draft-meta">
                                    <strong>{d.title}</strong>
                                    <span className={`pa-badge ${resolveTaskBadgeTone(task?.status, loadFailed)}`}>
                                      {statusLabel} · v{d.revision}
                                    </span>
                                  </div>
                                  <div className="pa-row-body">{d.summary}</div>
                                  <div className="pa-row-sub">
                                    <span>项目：{d.workspaceId ? (workspaceMap.get(d.workspaceId) ?? d.workspaceId) : "未指定"}</span>
                                    {d.resultEntityId && <span>任务 ID：{d.resultEntityId}</span>}
                                  </div>
                                  {d.resultEntityId && (
                                    <div className="pa-row-actions">
                                      <button
                                        type="button"
                                        className="btn btn-subtle"
                                        onClick={() => locateProjectTask(taskId)}
                                      >
                                        查看任务
                                      </button>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          {confirmedTaskDrafts.length > visibleTaskCount && (
                            <div className="pa-more-wrap">
                              <button
                                type="button"
                                className="btn btn-subtle"
                                onClick={() => {
                                  const nextCount = visibleTaskCount + 24;
                                  setVisibleTaskCount(nextCount);
                                  const nextIds = [...new Set(
                                    confirmedTaskDrafts
                                      .slice(visibleTaskCount, nextCount)
                                      .map((d) => d.resultEntityId)
                                      .filter((id): id is string => Boolean(id)),
                                  )];
                                  enqueueTaskFetch(nextIds);
                                }}
                              >
                                加载更多（剩余 {confirmedTaskDrafts.length - visibleTaskCount} 条）
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </section>

                    <section className="pa-section" aria-label="持续跟进中">
                      <h4 className="pa-section-title">持续跟进中（{activeWatches.length}）</h4>
                      {activeWatches.length === 0 ? (
                        <p className="pa-empty">暂无运行中的守望或周期提醒。</p>
                      ) : (
                        <div className="pa-list">
                          {activeWatches.map((w) => {
                            const statusLabel = resolveWatchStatusLabel(w, profile?.proactiveEnabled ?? true);
                            const formattedDue = formatWatchNextDue(w.nextDueAt, w.timezone);
                            return (
                              <div key={`active-${w.id}`} className="pa-row">
                                <div className="pa-row-main">
                                  <div className="pa-row-title">
                                    <strong>{w.title}</strong>
                                    <span className={`pa-badge ${resolveWatchBadgeTone(statusLabel)}`}>{statusLabel}</span>
                                  </div>
                                  <div className="pa-row-sub">
                                    <span>{formattedDue ? `下次：${formattedDue}` : "待调度"}</span>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </section>

                    <section className="pa-section" aria-label="最近交付与历史记录">
                      <h4 className="pa-section-title">最近交付与历史记录（{deliveredWatches.length + historicalDrafts.length}）</h4>
                      {deliveredWatches.length === 0 && historicalDrafts.length === 0 ? (
                        <p className="pa-empty">暂无已交付记录。</p>
                      ) : (
                        <div className="pa-list">
                          {deliveredWatches.map((w) => (
                            <div key={`delivered-${w.id}`} className="pa-row">
                              <div className="pa-row-main">
                                <strong>{w.title}</strong>
                                <div className="pa-row-sub">
                                  <span>{String(w.lastResult?.summary ?? "已执行")}</span>
                                  <span>{resolveWatchStatusLabel(w, profile?.proactiveEnabled ?? true)}</span>
                                </div>
                              </div>
                            </div>
                          ))}
                          {historicalDrafts.map((d) => (
                            <div key={`hist-${d.id}`} className="pa-row">
                              <div className="pa-row-main">
                                <div className="pa-draft-meta">
                                  <strong>{d.title}</strong>
                                  <span className="pa-badge">{d.status} · v{d.revision}</span>
                                </div>
                                <div className="pa-row-sub">
                                  <details><summary>草案详情</summary>版本 {d.revision} · 幂等键：{d.idempotencyKey}</details>
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  </div>
                );
              })()}
            </>
          )}
        </div>
      </div>

      {deleteMemoryTarget && (
        <ConfirmDialog
          title={`删除记忆「${deleteMemoryTarget.title}」？`}
          description="删除后，后续轮次将不再注入这条记忆；已有历史消息不会被改写，也无法撤销删除。"
          detail={(
            <div className="pa-delete-impact">
              <strong>受影响的当前话题（{affectedTopics.length}）</strong>
              {affectedTopics.length > 0 ? (
                <ul>
                  {affectedTopics.slice(0, 8).map(topic => (
                    <li key={topic.sessionId}>
                      {topic.title || "未命名话题"}
                      {topic.workspaceId ? ` · ${workspaceMap.get(topic.workspaceId) ?? topic.workspaceId}` : " · 个人范围"}
                    </li>
                  ))}
                  {affectedTopics.length > 8 && <li>另有 {affectedTopics.length - 8} 个话题</li>}
                </ul>
              ) : <p>当前没有绑定话题；新建话题也不会再读取这条记忆。</p>}
              <p>
                共享范围：{deleteMemoryTarget.scope === "personal"
                  ? "全部个人话题"
                  : `仅项目 ${workspaceMap.get(deleteMemoryTarget.scope) ?? deleteMemoryTarget.scope}`}
              </p>
            </div>
          )}
          confirmLabel="确认删除"
          cancelLabel="保留记忆"
          tone="danger"
          busy={deletingMemory}
          onConfirm={() => void deleteMemory()}
          onCancel={() => setDeleteMemoryTarget(null)}
        />
      )}

      {settingsOpen && profile && (
        <AssistantSettingsDialog
          profile={profile}
          workspaces={workspaces}
          onClose={() => setSettingsOpen(false)}
          onSaved={(next) => {
            setProfile(next);
            void loadAll();
          }}
        />
      )}
    </section>
  );
}
