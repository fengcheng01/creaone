/**
 * 个人助手对话内嵌交互组件（A04 / A08）
 * 复用现有 ChatStage 三栏架构，不另造聊天框：
 * - AssistantChatHeader：顶部唯一助手身份、授权范围胶囊（可快改）、当前/待生效底座双态胶囊与恢复默认按钮。
 * - AssistantTopicInlineCards：对话内持久化待确认草案卡（显式选目标项目、确认/取消）及结果与停止/撤销卡。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Clock3,
  ExternalLink,
  Pause,
  Play,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { EngineBrandIcon, ModelBrandIcon, ProviderBrandIcon } from "./icons/ModelBrandIcon";
import { resolveModelBrand, resolveProviderBrand } from "./icons/brandResolve";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type {
  AssistantActionDraft,
  AssistantEngineSpec,
  AssistantPermissionCap,
  AssistantProfile,
  AssistantTopic,
  AssistantWatch,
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
import { createLiveOpenHandler } from "../utils/projectControlLive";
import { rememberTaskFocus } from "../utils/taskFocus";
import { assistantTaskDraftPreview } from "../utils/assistantDraftPreview";
import { confirmAction } from "../utils/appDialog";

const taskStatusText: Record<string, string> = {
  todo: "待处理",
  queued: "排队中",
  in_progress: "进行中",
  waiting_approval: "待审批",
  pending_acceptance: "待验收",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
  stopping_for_reassign: "停止中",
};

const ACTIVE_TASK_STATUSES = new Set(["todo", "queued", "in_progress", "waiting_approval"]);

/** 个人助手对话顶栏：授权范围胶囊 + 当前/待生效底座双态胶囊 + 一键恢复默认。 */
export const AssistantChatHeader: React.FC<{
  sessionId: string;
  topicKind: "home" | "extra";
  sessionTitle?: string;
}> = ({ sessionId, topicKind, sessionTitle }) => {
  const workbench = useWorkbench();
  const { workspaces, harnesses = [], setMainView, toggleRightPanel, rightCollapsed, pushToast } = workbench;
  const models = workbench.models ?? [];
  const contextConnections = workbench.agentModelConnections ?? [];
  const [liveConnections, setLiveConnections] = useState<PublicAgentModelConnection[] | null>(null);
  const connections = liveConnections ?? contextConnections;
  const [profile, setProfile] = useState<AssistantProfile | null>(null);
  const [topic, setTopic] = useState<AssistantTopic | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [engineOpen, setEngineOpen] = useState(false);
  const [draftAuthIds, setDraftAuthIds] = useState<string[]>([]);
  const [draftPermCap, setDraftPermCap] = useState<AssistantPermissionCap>("standard");
  const [authSnapshot, setAuthSnapshot] = useState<{
    revision: number;
    authorizedWorkspaceIds: string[];
    permissionCap: AssistantPermissionCap;
  } | null>(null);
  const [targetHarnessId, setTargetHarnessId] = useState("creaone-native");
  const [targetModelValue, setTargetModelValue] = useState("");
  const [engineScope, setEngineScope] = useState<"topic" | "default">("topic");
  const [saving, setSaving] = useState(false);
  const refreshTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const headerLoadSeqRef = useRef(0);
  const headerSessionRef = useRef(sessionId);
  headerSessionRef.current = sessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const projectWorkspaces = useMemo(
    () => workspaces.filter((w) => w.kind !== "personal"),
    [workspaces],
  );

  const loadHeader = useCallback(async () => {
    const seq = ++headerLoadSeqRef.current;
    const reqSessionId = sessionId;
    try {
      const [p, ts] = await Promise.all([
        apiClient.assistantProfile(),
        apiClient.assistantTopics(),
      ]);
      // P1-03：仅接受当前会话的最新请求结果，丢弃切换前迟到响应。
      if (!mountedRef.current || seq !== headerLoadSeqRef.current || headerSessionRef.current !== reqSessionId) return;
      setProfile(p);
      setTopic(ts.find((item) => item.sessionId === reqSessionId) ?? null);
    } catch {
      // 顶栏状态刷新失败不打断对话主流程。
    }
  }, [sessionId]);

  useEffect(() => {
    setAuthOpen(false);
    setEngineOpen(false);
    setAuthSnapshot(null);
    setTopic(null);
    void loadHeader();
  }, [loadHeader]);

  useEffect(() => {
    const handleOpen = createLiveOpenHandler(() => {
      void loadHeader();
    });
    const unsubscribe = apiClient.subscribeSessionStream(null, {
      onOpen: handleOpen,
      onAssistantUpdated: () => {
        if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = window.setTimeout(() => {
          refreshTimerRef.current = null;
          void loadHeader();
        }, 120);
      },
    });
    return () => {
      unsubscribe();
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, [loadHeader]);

  const defaultEngineSpec: AssistantEngineSpec | null = profile
    ? {
        harnessId: profile.defaultHarnessId,
        providerId: profile.defaultProviderId,
        modelId: profile.defaultModelId,
        modelSource: profile.defaultModelSource,
      }
    : null;
  const queuedEngineSpec = topic?.queuedEngine ?? null;
  const nextEngineSpec = topic?.nextEngine ?? queuedEngineSpec ?? topic?.overrideEngine ?? defaultEngineSpec;
  const runningEngineSpec = topic?.runningEngine ?? null;
  const lastExecutedEngineSpec = topic?.lastExecutedEngine ?? null;
  const hasTopicOverride = Boolean(topic?.overrideEngine || topic?.queuedEngine);
  const formatSpec = (spec: AssistantEngineSpec | null | undefined) =>
    formatAssistantEngineDisplay(spec, { harnesses, models, connections });
  const activeHeaderSpec = runningEngineSpec
    ? runningEngineSpec
    : queuedEngineSpec
      ? (lastExecutedEngineSpec ?? topic?.overrideEngine ?? defaultEngineSpec)
      : lastExecutedEngineSpec && !isSameAssistantEngineSpec(lastExecutedEngineSpec, nextEngineSpec)
        ? lastExecutedEngineSpec
        : nextEngineSpec;
  const activeHeaderMeta = resolveAssistantSpecMeta(activeHeaderSpec, { harnesses, models, connections });
  const activeHeaderProviderBrand = activeHeaderMeta.providerId
    ? resolveProviderBrand({
        id: activeHeaderMeta.providerId,
        name: activeHeaderMeta.providerName,
        baseUrl: activeHeaderMeta.baseUrl,
      })
    : undefined;
  const activeHeaderModelBrand = activeHeaderMeta.modelId
    ? resolveModelBrand(activeHeaderMeta.modelId, activeHeaderProviderBrand ?? "generic")
    : null;
  const headerPrimaryLabel = runningEngineSpec
    ? `运行中：${formatSpec(runningEngineSpec)}`
    : queuedEngineSpec
      ? `当前：${formatSpec(lastExecutedEngineSpec ?? topic?.overrideEngine ?? defaultEngineSpec)}`
      : lastExecutedEngineSpec && !isSameAssistantEngineSpec(lastExecutedEngineSpec, nextEngineSpec)
        ? `上次运行：${formatSpec(lastExecutedEngineSpec)}`
        : `当前：${formatSpec(nextEngineSpec)}`;
  const headerSecondaryLabel = runningEngineSpec
    ? (nextEngineSpec && !isSameAssistantEngineSpec(runningEngineSpec, nextEngineSpec)
        ? `下一轮：${formatSpec(nextEngineSpec)}`
        : null)
    : queuedEngineSpec
      ? `待生效：${formatSpec(queuedEngineSpec)}`
      : lastExecutedEngineSpec && !isSameAssistantEngineSpec(lastExecutedEngineSpec, nextEngineSpec)
        ? `下一轮：${formatSpec(nextEngineSpec)}`
        : null;

  const modelChoices = useMemo(
    () => buildAssistantModelChoices({ harnessId: targetHarnessId, harnesses, models, connections }),
    [targetHarnessId, harnesses, models, connections],
  );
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

  const openAuthPopover = () => {
    if (profile) {
      setDraftAuthIds(profile.authorizedWorkspaceIds);
      setDraftPermCap(profile.permissionCap);
      // P1-09：冻结打开授权浮层时的 revision 与原始值，避免后台刷新后覆写并发修改。
      setAuthSnapshot({
        revision: profile.revision,
        authorizedWorkspaceIds: profile.authorizedWorkspaceIds,
        permissionCap: profile.permissionCap,
      });
    }
    setEngineOpen(false);
    setAuthOpen((prev) => !prev);
  };

  const openEnginePopover = () => {
    const base = nextEngineSpec ?? defaultEngineSpec;
    const nextHarness = base?.harnessId ?? "creaone-native";
    const initialChoices = buildAssistantModelChoices({ harnessId: nextHarness, harnesses, models, connections });
    const matched = findAssistantEngineChoice(initialChoices, base);
    setTargetHarnessId(nextHarness);
    setTargetModelValue(matched?.value ?? initialChoices[0]?.value ?? "");
    setEngineScope("topic");
    setAuthOpen(false);
    setEngineOpen((prev) => {
      const opening = !prev;
      if (opening && typeof apiClient.listAgentModelConnections === "function") {
        void apiClient.listAgentModelConnections().then((latest) => {
          if (mountedRef.current && Array.isArray(latest)) setLiveConnections(latest);
        }).catch(() => {});
      }
      return opening;
    });
  };

  const handleHarnessChange = (nextHarnessId: string) => {
    setTargetHarnessId(nextHarnessId);
    const nextChoices = buildAssistantModelChoices({ harnessId: nextHarnessId, harnesses, models, connections });
    setTargetModelValue(nextChoices[0]?.value ?? "");
  };

  const handleSaveAuth = async () => {
    if (!profile || saving) return;
    const base = authSnapshot ?? {
      revision: profile.revision,
      authorizedWorkspaceIds: profile.authorizedWorkspaceIds,
      permissionCap: profile.permissionCap,
    };
    const patch: {
      expectedRevision: number;
      authorizedWorkspaceIds?: string[];
      permissionCap?: AssistantPermissionCap;
    } = { expectedRevision: base.revision };
    const authChanged = draftAuthIds.length !== base.authorizedWorkspaceIds.length
      || draftAuthIds.some((id) => !base.authorizedWorkspaceIds.includes(id));
    if (authChanged) patch.authorizedWorkspaceIds = draftAuthIds;
    if (draftPermCap !== base.permissionCap) patch.permissionCap = draftPermCap;
    if (!authChanged && draftPermCap === base.permissionCap) {
      setAuthOpen(false);
      return;
    }
    const addedWorkspaceIds = draftAuthIds.filter(id => !base.authorizedWorkspaceIds.includes(id));
    if (addedWorkspaceIds.length > 0 || (base.permissionCap === "read_only" && draftPermCap === "standard")) {
      const addedNames = addedWorkspaceIds.map(id =>
        projectWorkspaces.find(workspace => workspace.id === id)?.name ?? id);
      const confirmed = await confirmAction({
        title: "扩大个人助手访问范围？",
        description: [
          addedNames.length ? `本次新增项目：${addedNames.join("、")}` : "",
          base.permissionCap === "read_only" && draftPermCap === "standard"
            ? "权限上限将从只读保护调整为标准审批。" : "",
          "保存后生效；撤销项目会立即暂停相关提醒并清理待处理授权范围。",
        ].filter(Boolean).join("\n"),
        confirmLabel: "确认扩大并保存",
        cancelLabel: "返回检查",
        tone: "primary",
      });
      if (!confirmed) return;
    }
    setSaving(true);
    try {
      const updated = await apiClient.updateAssistantProfile(patch);
      if (!mountedRef.current) return;
      setProfile(updated);
      setAuthSnapshot(null);
      setAuthOpen(false);
      pushToast("授权范围已更新");
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "更新授权范围失败", "error");
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleSwitchEngine = async () => {
    if (!profile || saving) return;
    const chosen = modelChoices.find((item) => item.value === targetModelValue) ?? modelChoices[0];
    const spec: AssistantEngineSpec = chosen?.spec ?? {
      harnessId: targetHarnessId,
      providerId: "",
      modelId: "",
      modelSource: "default",
    };
    setSaving(true);
    try {
      await apiClient.switchAssistantEngine(sessionId, engineScope, spec);
      if (!mountedRef.current) return;
      setEngineOpen(false);
      pushToast(engineScope === "default" ? "已更新助手默认底座" : "已排队待生效底座，将在下一轮切换");
      await loadHeader();
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "切换底座失败", "error");
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleResetEngine = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await apiClient.clearAssistantTopicEngine(sessionId);
      if (!mountedRef.current) return;
      setEngineOpen(false);
      pushToast("已恢复助手默认底座");
      await loadHeader();
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "恢复默认底座失败", "error");
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const harnessOptions = useMemo(() => {
    if (harnesses.length > 0) {
      return harnesses.map((h) => ({ id: h.id, label: h.id === "creaone-native" ? "CreaOne 内置" : (h.name || h.id) }));
    }
    return [
      { id: "creaone-native", label: "CreaOne 内置" },
      { id: "claude-code", label: "Claude Code" },
      { id: "codex", label: "Codex" },
    ];
  }, [harnesses]);

  const authorizedCount = profile?.authorizedWorkspaceIds.length ?? 0;
  const selectedChoiceSpec = (modelChoices.find((item) => item.value === targetModelValue) ?? modelChoices[0])?.spec ?? {
    harnessId: targetHarnessId,
    providerId: "",
    modelId: "",
    modelSource: "default" as const,
  };
  const selectedChoiceMeta = resolveAssistantSpecMeta(selectedChoiceSpec, { harnesses, models, connections });
  const selectedProviderBrand = selectedChoiceMeta.providerId
    ? resolveProviderBrand({
        id: selectedChoiceMeta.providerId,
        name: selectedChoiceMeta.providerName,
        baseUrl: selectedChoiceMeta.baseUrl,
      })
    : null;
  const selectedModelBrand = selectedChoiceMeta.modelId
    ? resolveModelBrand(selectedChoiceMeta.modelId, selectedProviderBrand ?? "generic")
    : null;

  return (
    <header className="pa-chat-header" aria-label="个人助手对话栏">
      <div className="pa-chat-header-main">
        <div className="pa-chat-title-group">
          <strong className="pa-chat-assistant-name">{profile?.name ?? "我的 Bot"}</strong>
          <span className="pa-chat-topic-pill">{topicKind === "home" ? "主对话" : "话题"}</span>
          {sessionTitle && <span className="pa-chat-topic-title" title={sessionTitle}>{sessionTitle}</span>}
        </div>

        <div className="pa-chat-controls">
          <div className="pa-popover-anchor">
            <button
              type="button"
              className="pa-pill-btn"
              aria-expanded={authOpen}
              aria-label="调整授权范围"
              onClick={openAuthPopover}
            >
              <ShieldCheck size={13} aria-hidden="true" />
              <span>
                {profile?.permissionCap === "read_only" ? "只读保护" : "标准授权"} · {authorizedCount > 0 ? `${authorizedCount} 个项目` : "仅个人"}
              </span>
            </button>
            {authOpen && (
              <div className="pa-inline-popover pa-auth-popover" role="dialog" aria-label="授权范围与权限上限">
                <div className="pa-popover-head">
                  <strong>授权范围与权限上限</strong>
                  <button type="button" className="pa-icon-btn" aria-label="关闭授权浮层" onClick={() => setAuthOpen(false)}>
                    <X size={13} />
                  </button>
                </div>
                <label className="pa-field">
                  <span>权限上限</span>
                  <select
                    className="pa-select"
                    value={draftPermCap}
                    onChange={(e) => setDraftPermCap(e.target.value as AssistantPermissionCap)}
                  >
                    <option value="standard">标准授权（允许在已授权项目执行）</option>
                    <option value="read_only">只读保护（禁止项目写入与派发）</option>
                  </select>
                </label>
                <div className="pa-field pa-check-field">
                  <span>已授权项目工作空间</span>
                  <div className="pa-check-list">
                    {projectWorkspaces.length === 0 ? (
                      <small className="pa-muted">暂无项目工作空间</small>
                    ) : projectWorkspaces.map((ws) => (
                      <label key={ws.id} className="pa-check-row" title={ws.name}>
                        <input
                          type="checkbox"
                          checked={draftAuthIds.includes(ws.id)}
                          onChange={() => setDraftAuthIds((prev) =>
                            prev.includes(ws.id) ? prev.filter((id) => id !== ws.id) : [...prev, ws.id])}
                        />
                        <span title={ws.name}>{ws.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="pa-popover-actions">
                  <button type="button" className="btn btn-subtle" onClick={() => setAuthOpen(false)}>取消</button>
                  <button type="button" className="btn btn-accent" disabled={saving} onClick={() => void handleSaveAuth()}>
                    保存授权
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="pa-popover-anchor">
            <button
              type="button"
              className="pa-pill-btn pa-engine-pill"
              aria-expanded={engineOpen}
              aria-label="切换助手底座"
              onClick={openEnginePopover}
            >
              <EngineBrandIcon harnessId={activeHeaderMeta.engineId} size={13} />
              {activeHeaderModelBrand && (
                <ModelBrandIcon brand={activeHeaderModelBrand} size={13} />
              )}
              <span className="pa-engine-current">{headerPrimaryLabel}</span>
              {headerSecondaryLabel && (
                <span className="pa-engine-queued">{headerSecondaryLabel}</span>
              )}
            </button>
            {engineOpen && (
              <div className="pa-inline-popover" role="dialog" aria-label="切换助手执行底座">
                <div className="pa-popover-head">
                  <strong>切换执行底座</strong>
                  <button type="button" className="pa-icon-btn" aria-label="关闭底座浮层" onClick={() => setEngineOpen(false)}>
                    <X size={13} />
                  </button>
                </div>
                <label className="pa-field">
                  <span>引擎</span>
                  <select className="pa-select" aria-label="选择引擎" value={targetHarnessId} onChange={(e) => handleHarnessChange(e.target.value)}>
                    {harnessOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>{opt.label}</option>
                    ))}
                  </select>
                </label>
                <label className="pa-field">
                  <span>模型与供应商</span>
                  <select
                    className="pa-select"
                    aria-label="选择模型"
                    value={targetModelValue}
                    onChange={(e) => setTargetModelValue(e.target.value)}
                  >
                    {groupedModelChoices.map((group) => (
                      <optgroup key={group.group} label={group.group}>
                        {group.items.map((item) => (
                          <option key={item.value} value={item.value}>{item.label}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
                <label className="pa-field">
                  <span>生效范围</span>
                  <select className="pa-select" value={engineScope} onChange={(e) => setEngineScope(e.target.value as "topic" | "default")}>
                    <option value="topic">仅当前话题下一轮（排队待生效）</option>
                    <option value="default">修改助手默认底座</option>
                  </select>
                </label>
                <div className="pa-engine-preview" aria-label="当前所选执行路由预览">
                  <EngineBrandIcon harnessId={selectedChoiceMeta.engineId} size={13} />
                  {selectedChoiceMeta.providerId && (
                    <ProviderBrandIcon
                      provider={{
                        id: selectedChoiceMeta.providerId,
                        name: selectedChoiceMeta.providerName,
                        baseUrl: selectedChoiceMeta.baseUrl,
                      }}
                      size={13}
                    />
                  )}
                  {selectedModelBrand && (
                    <ModelBrandIcon brand={selectedModelBrand} size={13} />
                  )}
                  <span>{formatSpec(selectedChoiceSpec)}</span>
                </div>
                <div className="pa-popover-actions">
                  {hasTopicOverride && (
                    <button type="button" className="btn btn-subtle" disabled={saving} onClick={() => void handleResetEngine()}>
                      <RotateCcw size={12} /> 恢复助手默认
                    </button>
                  )}
                  <button type="button" className="btn btn-accent" disabled={saving} onClick={() => void handleSwitchEngine()}>
                    应用切换
                  </button>
                </div>
              </div>
            )}
          </div>

          {hasTopicOverride && (
            <button
              type="button"
              className="btn btn-subtle pa-reset-engine-btn"
              disabled={saving}
              onClick={() => void handleResetEngine()}
            >
              <RotateCcw size={12} aria-hidden="true" />
              恢复默认
            </button>
          )}

          <button type="button" className="btn btn-subtle" onClick={() => setMainView("assistant")}>
            <Settings2 size={12} aria-hidden="true" />
            助手空间
          </button>
          <button type="button" className="btn btn-subtle" onClick={() => toggleRightPanel()}>
            {rightCollapsed ? "活动" : "收起"}
          </button>
        </div>
      </div>
    </header>
  );
};

/** 个人助手话题内联草案确认卡与结果/停止/撤销卡。 */
export const AssistantTopicInlineCards: React.FC<{ sessionId: string }> = ({ sessionId }) => {
  const { workspaces, selectSession, setMainView, pushToast } = useWorkbench();
  const [profile, setProfile] = useState<AssistantProfile | null>(null);
  const [drafts, setDrafts] = useState<AssistantActionDraft[]>([]);
  const [watches, setWatches] = useState<AssistantWatch[]>([]);
  const [taskById, setTaskById] = useState<Record<string, ProjectTask>>({});
  const [taskErrorById, setTaskErrorById] = useState<Record<string, boolean>>({});
  const [selectedWsByDraft, setSelectedWsByDraft] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const cardsLoadSeqRef = useRef(0);
  const cardsSessionRef = useRef(sessionId);
  cardsSessionRef.current = sessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const workspaceMap = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces]);

  const loadCards = useCallback(async () => {
    const seq = ++cardsLoadSeqRef.current;
    const reqSessionId = sessionId;
    try {
      const [p, ds, ws] = await Promise.all([
        apiClient.assistantProfile(),
        apiClient.assistantDrafts(reqSessionId),
        apiClient.assistantWatches(),
      ]);
      // P1-03：仅接收当前会话最新请求序号的响应，丢弃切换前的迟到结果。
      if (!mountedRef.current || seq !== cardsLoadSeqRef.current || cardsSessionRef.current !== reqSessionId) return;
      setProfile(p);
      setDrafts(ds);
      setWatches(ws.filter((w) => w.originTopicId === reqSessionId));

      const taskIds = [...new Set(
        ds
          .filter((d) => d.status === "confirmed" && d.resultEntityKind === "project_task" && d.resultEntityId)
          .map((d) => d.resultEntityId!),
      )].slice(0, 6);
      if (taskIds.length > 0) {
        const fetched = await Promise.allSettled(taskIds.map((id) => apiClient.projectTask(id)));
        if (!mountedRef.current || seq !== cardsLoadSeqRef.current || cardsSessionRef.current !== reqSessionId) return;
        const nextMap: Record<string, ProjectTask> = {};
        const nextErrors: Record<string, boolean> = {};
        fetched.forEach((item, index) => {
          const id = taskIds[index];
          if (item.status === "fulfilled" && item.value) nextMap[item.value.id] = item.value;
          else nextErrors[id] = true;
        });
        setTaskById(nextMap);
        setTaskErrorById(nextErrors);
      } else {
        setTaskById({});
        setTaskErrorById({});
      }
    } catch {
      // 内联卡片读取失败不影响聊天主输入。
    }
  }, [sessionId]);

  useEffect(() => {
    // 切换话题时立即清空旧卡片状态，防止误操作上一话题的草案。
    setDrafts([]);
    setWatches([]);
    setTaskById({});
    setTaskErrorById({});
    setSelectedWsByDraft({});
    void loadCards();
  }, [loadCards]);

  useEffect(() => {
    const scheduleRefresh = () => {
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        void loadCards();
      }, 120);
    };
    const handleOpen = createLiveOpenHandler(scheduleRefresh);
    const unsubscribe = apiClient.subscribeSessionStream(null, {
      onOpen: handleOpen,
      onAssistantUpdated: scheduleRefresh,
      onProjectControlUpdated: scheduleRefresh,
    });
    return () => {
      unsubscribe();
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, [loadCards]);

  const authorizedWorkspaces = useMemo(
    () => (profile?.authorizedWorkspaceIds ?? []).map((id) => ({ id, name: workspaceMap.get(id) ?? id })),
    [profile?.authorizedWorkspaceIds, workspaceMap],
  );

  const pendingDrafts = drafts.filter((d) => d.status === "pending");
  const recentTaskDrafts = drafts
    .filter((d) => d.status === "confirmed" && d.resultEntityKind === "project_task" && d.resultEntityId)
    .slice(0, 3);
  const recentWatches = watches.slice(0, 3);

  if (pendingDrafts.length === 0 && recentTaskDrafts.length === 0 && recentWatches.length === 0) {
    return null;
  }

  const handleConfirm = async (draft: AssistantActionDraft) => {
    if (busyId) return;
    const chosenWs = (selectedWsByDraft[draft.id] ?? draft.workspaceId ?? "").trim();
    if (draft.draftKind === "project_task" && !chosenWs) {
      pushToast("请先显式选定目标项目（系统不会默认选第一个已授权项目）", "error");
      return;
    }
    if (chosenWs && profile && !profile.authorizedWorkspaceIds.includes(chosenWs)) {
      pushToast("所选项目已不在当前授权列表中，请重新选择", "error");
      return;
    }
    setBusyId(draft.id);
    try {
      const res = await apiClient.confirmAssistantDraft(draft.id, {
        expectedRevision: draft.revision,
        workspaceId: chosenWs || null,
      });
      if (!mountedRef.current) return;
      if (res.duplicate && res.taskId && draft.draftKind === "project_task") {
        pushToast("该草案已确认，已定位到原有任务", "info");
        rememberTaskFocus(res.taskId);
        window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId: res.taskId } }));
        setMainView("tasks");
        return;
      }
      pushToast(res.duplicate
        ? "该草案已处理（幂等保护，未重复执行）"
        : draft.draftKind === "project_task" ? "已确认并开始执行" : "提醒计划已确认并保存");
      await loadCards();
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "确认草案失败", "error");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleCancelDraft = async (draft: AssistantActionDraft) => {
    if (busyId) return;
    setBusyId(draft.id);
    try {
      await apiClient.cancelAssistantDraft(draft.id, draft.revision);
      if (!mountedRef.current) return;
      pushToast("已取消该待确认草案");
      await loadCards();
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "取消草案失败", "error");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleCancelTask = async (task: ProjectTask) => {
    if (busyId) return;
    setBusyId(task.id);
    try {
      await apiClient.cancelProjectTask(
        task.id,
        task.revision,
        "用户在个人助手对话内停止/撤销",
        `pa-cancel-${task.id}-${task.revision}`,
      );
      if (!mountedRef.current) return;
      pushToast("已停止/撤销项目任务");
      await loadCards();
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "停止任务失败", "error");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleToggleWatch = async (watch: AssistantWatch) => {
    if (busyId) return;
    setBusyId(watch.id);
    try {
      await apiClient.updateAssistantWatch(watch.id, {
        enabled: !watch.enabled,
        expectedRevision: watch.revision,
      });
      if (!mountedRef.current) return;
      pushToast(watch.enabled ? "已暂停该提醒/守望" : "已恢复该提醒/守望");
      await loadCards();
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "更新守望失败", "error");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const handleDeleteWatch = async (watch: AssistantWatch) => {
    if (busyId) return;
    setBusyId(watch.id);
    try {
      await apiClient.deleteAssistantWatch(watch.id);
      if (!mountedRef.current) return;
      pushToast("已撤销删除该提醒/守望");
      await loadCards();
    } catch (error) {
      if (!mountedRef.current) return;
      pushToast(error instanceof Error ? error.message : "删除守望失败", "error");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  return (
    <section className="pa-inline-cards" aria-label="助手操作确认与结果">
      {pendingDrafts.map((draft) => {
        const value = selectedWsByDraft[draft.id] ?? draft.workspaceId ?? "";
        const busy = busyId === draft.id;
        const taskPreview = draft.draftKind === "project_task"
          ? assistantTaskDraftPreview(draft.payload)
          : null;
        return (
          <article key={draft.id} className="pa-action-card is-pending">
            <div className="pa-action-card-head">
              <span className="pa-card-badge">待确认</span>
              <strong>{draft.title}</strong>
              <span className="pa-card-meta">v{draft.revision}</span>
            </div>
            <p className="pa-action-card-desc">{draft.summary}</p>
            {taskPreview?.description && (
              <p className="pa-action-card-desc pa-draft-description">{taskPreview.description}</p>
            )}
            {taskPreview && taskPreview.criteria.length > 0 && (
              <ol className="pa-draft-criteria" aria-label="待确认验收条件">
                {taskPreview.criteria.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}
              </ol>
            )}
            {draft.draftKind === "project_task" && (
              <label className="pa-inline-select">
                <span>目标项目</span>
                <select
                  className="pa-select"
                  aria-label="选择目标项目"
                  value={value}
                  onChange={(e) => setSelectedWsByDraft((prev) => ({ ...prev, [draft.id]: e.target.value }))}
                >
                  <option value="">请选择目标项目…</option>
                  {authorizedWorkspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>{ws.name}</option>
                  ))}
                </select>
              </label>
            )}
            <div className="pa-action-card-actions">
              <button
                type="button"
                className="btn btn-accent"
                disabled={busy}
                onClick={() => void handleConfirm(draft)}
              >
                <CheckCircle2 size={13} aria-hidden="true" />
                {draft.draftKind === "project_task" ? "确认并执行" : "确认并启用"}
              </button>
              <button
                type="button"
                className="btn btn-subtle"
                disabled={busy}
                onClick={() => void handleCancelDraft(draft)}
              >
                取消
              </button>
            </div>
          </article>
        );
      })}

      {recentTaskDrafts.map((draft) => {
        const task = draft.resultEntityId ? taskById[draft.resultEntityId] : undefined;
        const activeRun = task
          ? (task.runs?.find((r) => r.id === task.activeRunId) ?? task.runs?.[0] ?? null)
          : null;
        // G02：优先跳转当前活跃运行的实际会话，避免转派未指定关联会话时误开旧会话。
        const execSessionId = activeRun?.sessionId || task?.linkedSessionId || null;
        const taskLoadFailed = Boolean(draft.resultEntityId && taskErrorById[draft.resultEntityId]);
        const status = task?.status ?? (taskLoadFailed ? "unknown" : "queued");
        const statusLabel = status === "unknown" ? "状态未知" : (taskStatusText[status] ?? status);
        const canCancel = Boolean(task && ACTIVE_TASK_STATUSES.has(status));
        const hasExecSession = Boolean(execSessionId && execSessionId !== sessionId);
        return (
          <article key={`result-${draft.id}`} className="pa-action-card is-result">
            <div className="pa-action-card-head">
              <span className="pa-card-badge is-result">{statusLabel}</span>
              <strong>{task?.title ?? draft.title}</strong>
              {(task?.workspaceName || draft.workspaceId) && (
                <span className="pa-card-meta">
                  {task?.workspaceName ?? workspaceMap.get(draft.workspaceId!) ?? draft.workspaceId}
                </span>
              )}
            </div>
            <div className="pa-action-card-actions">
              {canCancel && task && (
                <button
                  type="button"
                  className="btn btn-subtle"
                  disabled={busyId === task.id}
                  onClick={() => void handleCancelTask(task)}
                >
                  <Square size={12} aria-hidden="true" />
                  停止/撤销
                </button>
              )}
              {hasExecSession && execSessionId && (
                <button
                  type="button"
                  className="btn btn-subtle"
                  onClick={() => {
                    void selectSession(execSessionId);
                    setMainView("chat");
                  }}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  打开执行会话
                </button>
              )}
              {draft.resultEntityId && (
                <button
                  type="button"
                  className="btn btn-subtle"
                  onClick={() => {
                    rememberTaskFocus(draft.resultEntityId!);
                    window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId: draft.resultEntityId } }));
                    setMainView("tasks");
                  }}
                >
                  查看任务
                </button>
              )}
            </div>
          </article>
        );
      })}

      {recentWatches.map((watch) => {
        const lastFail = watch.lastResult && watch.lastResult.status === "failed"
          ? String(watch.lastResult.error ?? watch.lastResult.summary ?? "")
          : "";
        const statusLabel = resolveWatchStatusLabel(watch, profile?.proactiveEnabled ?? true);
        const formattedDue = formatWatchNextDue(watch.nextDueAt, watch.timezone);
        return (
        <article key={`watch-${watch.id}`} className="pa-action-card is-watch">
          <div className="pa-action-card-head">
            <Clock3 size={13} aria-hidden="true" />
            <strong>{watch.title}</strong>
            <span className="pa-card-meta">
              {statusLabel} · {watch.notifyPolicy === "always" ? "每次通知" : "异常通知"} · 停止：{watch.stopPolicy}
              {formattedDue ? ` · 下次：${formattedDue}` : ""}
            </span>
          </div>
          {lastFail && (
            <p className="pa-action-card-desc">最近失败：{lastFail}</p>
          )}
          <div className="pa-action-card-actions">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={busyId === watch.id}
              onClick={() => void handleToggleWatch(watch)}
            >
              {watch.enabled ? <Pause size={12} aria-hidden="true" /> : <Play size={12} aria-hidden="true" />}
              {watch.enabled ? "暂停" : "恢复"}
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={busyId === watch.id}
              onClick={() => void handleDeleteWatch(watch)}
            >
              <Trash2 size={12} aria-hidden="true" />
              撤销删除
            </button>
          </div>
        </article>
        );
      })}
    </section>
  );
};
