/**
 * V2.1 全局唯一长期个人助手页面
 * 融入 CreaOne 现有三栏架构（无多余 Icon Rail，非对话态不展示右侧栏），
 * 集中管理话题与底座双态切换、单一权威记忆、条件守望/周期提醒与持久化确认草案。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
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
import { createLiveOpenHandler } from "../utils/projectControlLive";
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
  ProjectTask,
} from "../types/contract";
import {
  buildAssistantModelChoices,
  findAssistantEngineChoice,
  formatAssistantEngineDisplay,
  isSameAssistantEngineSpec,
} from "../utils/assistantRouting";
import { formatWatchNextDue, resolveWatchStatusLabel } from "../utils/assistantWatchFormat";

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

/** 个人助手设置弹窗（包含权限上限、已授权项目、每日预算与主动频率上限）。 */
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
    dailyTokenBudget: String(profile.dailyTokenBudget ?? ""),
    dailyCallBudget: String(profile.dailyCallBudget ?? ""),
    dailyDurationMin: profile.dailyDurationMsBudget ? String(Math.round(profile.dailyDurationMsBudget / 60_000)) : "",
    dailyCostBudgetUsd: String(profile.dailyCostBudgetUsd ?? ""),
    proactiveDailyCap: String(profile.proactiveDailyCap),
    budgetExceededAction: profile.budgetExceededAction,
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
  const [dailyTokenBudget, setDailyTokenBudget] = useState(String(profile.dailyTokenBudget ?? ""));
  const [dailyCallBudget, setDailyCallBudget] = useState(String(profile.dailyCallBudget ?? ""));
  const [dailyDurationMin, setDailyDurationMin] = useState(
    profile.dailyDurationMsBudget ? String(Math.round(profile.dailyDurationMsBudget / 60_000)) : "",
  );
  const [dailyCostBudgetUsd, setDailyCostBudgetUsd] = useState(String(profile.dailyCostBudgetUsd ?? ""));
  const [proactiveDailyCap, setProactiveDailyCap] = useState(String(profile.proactiveDailyCap));
  const [budgetExceededAction, setBudgetExceededAction] = useState(profile.budgetExceededAction);
  const [ambientMemoryEnabled, setAmbientMemoryEnabled] = useState(profile.ambientMemoryEnabled);
  const [proactiveEnabled, setProactiveEnabled] = useState(profile.proactiveEnabled);
  const [memoryUpkeepEnabled, setMemoryUpkeepEnabled] = useState(profile.memoryUpkeepEnabled);
  const [saving, setSaving] = useState(false);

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
      if (dailyTokenBudget.trim() !== snap.dailyTokenBudget) {
        patch.dailyTokenBudget = dailyTokenBudget.trim() ? Number(dailyTokenBudget) : null;
      }
      if (dailyCallBudget.trim() !== snap.dailyCallBudget) {
        patch.dailyCallBudget = dailyCallBudget.trim() ? Number(dailyCallBudget) : null;
      }
      if (dailyDurationMin.trim() !== snap.dailyDurationMin) {
        patch.dailyDurationMsBudget = dailyDurationMin.trim() ? Number(dailyDurationMin) * 60_000 : null;
      }
      if (dailyCostBudgetUsd.trim() !== snap.dailyCostBudgetUsd) {
        patch.dailyCostBudgetUsd = dailyCostBudgetUsd.trim() ? Number(dailyCostBudgetUsd) : null;
      }
      if (proactiveDailyCap !== snap.proactiveDailyCap) {
        patch.proactiveDailyCap = Number(proactiveDailyCap) || 0;
      }
      if (budgetExceededAction !== snap.budgetExceededAction) patch.budgetExceededAction = budgetExceededAction;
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
    <div className="modal-backdrop" role="presentation" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <section className="pc-dialog" role="dialog" aria-modal="true" aria-label="个人助手设置">
        <header className="pc-dialog-head">
          <h3>个人助手设置 · {profile.name}</h3>
          <button type="button" className="icon-btn" aria-label="关闭设置" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <form onSubmit={handleSave} className="pc-dialog-body">
          <div className="pc-form-grid">
            <label>
              <span>助手名称</span>
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
            </label>
            <label>
              <span>默认引擎</span>
              <select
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
            </label>
            <label>
              <span>默认模型与供应商</span>
              <select value={defaultModelValue} onChange={(e) => setDefaultModelValue(e.target.value)}>
                {groupedModelChoices.map((group) => (
                  <optgroup key={group.group} label={group.group}>
                    {group.items.map((item) => (
                      <option key={item.value} value={item.value}>{item.label}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <label>
              <span>权限上限</span>
              <select value={permissionCap} onChange={(e) => setPermissionCap(e.target.value as AssistantPermissionCap)}>
                <option value="standard">标准审批（受工作空间与高风险门禁约束）</option>
                <option value="read_only">只读保护（禁止修改与写入）</option>
              </select>
            </label>
          </div>
          <label className="pc-field">
            <span>交流风格与偏好</span>
            <textarea rows={2} value={stylePrompt} onChange={(e) => setStylePrompt(e.target.value)} />
          </label>
          <div className="pc-field">
            <span>已授权项目工作空间（撤销后立即失效记忆缓存并暂停关联守望）</span>
            {projectWorkspaces.length === 0 ? (
              <small>暂无可授权的项目工作空间。</small>
            ) : (
              <div className="pc-checkbox-list">
                {projectWorkspaces.map((ws) => (
                  <label key={ws.id} className="pc-checkbox-row">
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
          <div className="pc-form-grid">
            <label>
              <span>每日 Token 上限</span>
              <input type="number" min={1000} step={1000} value={dailyTokenBudget} onChange={(e) => setDailyTokenBudget(e.target.value)} />
            </label>
            <label>
              <span>每日调用次数上限</span>
              <input type="number" min={1} value={dailyCallBudget} onChange={(e) => setDailyCallBudget(e.target.value)} />
            </label>
            <label>
              <span>每日时长上限（分钟）</span>
              <input type="number" min={1} value={dailyDurationMin} onChange={(e) => setDailyDurationMin(e.target.value)} />
            </label>
            <label>
              <span>每日成本上限（USD）</span>
              <input type="number" min={0.01} step={0.01} value={dailyCostBudgetUsd} onChange={(e) => setDailyCostBudgetUsd(e.target.value)} />
            </label>
            <label>
              <span>主动守望每日最高次数</span>
              <input type="number" min={0} value={proactiveDailyCap} onChange={(e) => setProactiveDailyCap(e.target.value)} />
            </label>
            <label>
              <span>超限处理策略</span>
              <select value={budgetExceededAction} onChange={(e) => setBudgetExceededAction(e.target.value as "block_new" | "pause_proactive")}>
                <option value="pause_proactive">仅暂停主动守望与整理</option>
                <option value="block_new">暂停主动与新任务</option>
              </select>
            </label>
          </div>
          <div className="pc-checkbox-list">
            <label className="pc-checkbox-row">
              <input type="checkbox" checked={ambientMemoryEnabled} onChange={(e) => setAmbientMemoryEnabled(e.target.checked)} />
              <span>启用低摩擦隐式记忆（识别明确偏好时记入并提示撤销）</span>
            </label>
            <label className="pc-checkbox-row">
              <input type="checkbox" checked={proactiveEnabled} onChange={(e) => setProactiveEnabled(e.target.checked)} />
              <span>启用主动发现待办（默认关闭，仅只读检查已授权范围）</span>
            </label>
            <label className="pc-checkbox-row">
              <input type="checkbox" checked={memoryUpkeepEnabled} onChange={(e) => setMemoryUpkeepEnabled(e.target.checked)} />
              <span>启用定期整理记忆（仅在预算充足时生成建议）</span>
            </label>
          </div>
          <footer className="pc-dialog-foot">
            <button type="button" className="btn-secondary" onClick={onClose}>取消</button>
            <button type="submit" className="btn-primary" disabled={saving}>{saving ? "保存中…" : "保存设置"}</button>
          </footer>
        </form>
      </section>
    </div>
  );
}

/** 个人助手单页主组件。 */
export function PersonalAssistantPage() {
  const workbench = useWorkbench();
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
  const [localTab, setLocalTab] = useState<AssistantTab>(workbench.assistantActiveTab ?? "topics");
  const tab = workbench.assistantActiveTab ?? localTab;
  const setTab = useCallback((next: AssistantTab) => {
    setLocalTab(next);
    workbench.setAssistantActiveTab?.(next);
  }, [workbench]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [memoryQuery, setMemoryQuery] = useState("");
  const [editingMemory, setEditingMemory] = useState<{ id: string; title: string; content: string; kind: AssistantMemoryKind; revision: number } | null>(null);
  const [newMemoryTitle, setNewMemoryTitle] = useState("");
  const [newMemoryContent, setNewMemoryContent] = useState("");
  const [newMemoryKind, setNewMemoryKind] = useState<AssistantMemoryKind>("rule");
  const [newMemoryScope, setNewMemoryScope] = useState("personal");
  const [newTopicTitle, setNewTopicTitle] = useState("");
  const [newTopicWorkspaceId, setNewTopicWorkspaceId] = useState("");
  const [selectedDraftWorkspace, setSelectedDraftWorkspace] = useState<Record<string, string>>({});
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
    const requestedQuery = memoryQueryRef.current;
    const memSeq = ++memorySearchSeqRef.current;
    try {
      const [p, u, ts, ms, ws, ds] = await Promise.all([
        apiClient.assistantProfile(),
        apiClient.assistantUsage(),
        apiClient.assistantTopics(),
        apiClient.assistantMemories(requestedQuery ? { q: requestedQuery } : {}),
        apiClient.assistantWatches(),
        apiClient.assistantDrafts(),
      ]);
      if (!mountedRef.current || seq !== loadAllSeqRef.current) return;
      setProfile(p);
      setUsage(u);
      setTopics(ts);
      // H09：仅对记忆列表独立核对共用版本与当前查询词，避免旧全页刷新覆盖新搜索结果，同时正常更新其他面板。
      if (memSeq === memorySearchSeqRef.current && memoryQueryRef.current === requestedQuery) {
        setMemories(ms);
      }
      setWatches(ws);
      setDrafts(ds);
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
      pushToast(error instanceof Error ? error.message : "读取个人助手数据失败", "error");
    }
  }, [pushToast, enqueueTaskFetch]);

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
      pushToast("记忆已写入权威记忆表");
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
      setEditingMemory(null);
      pushToast("记忆已更新");
      await loadMemoriesOnly(memoryQuery);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新记忆失败，请刷新核对版本", "error");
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
      pushToast(res.duplicate ? "该草案已处理（幂等保护，未重复执行）" : "已确认并启动");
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

  return (
    <section className="bots-page" aria-label="个人助手">
      <header className="pc-page-head">
        <div>
          <span className="pc-eyebrow">全局唯一长期个人助手</span>
          <h2>{profile?.name ?? "小一"}</h2>
          <p>
            单一权威记忆、多话题独立底座、免打扰分级执行与条件守望。
            {profile ? ` 当前默认底座：${formatSpec({ harnessId: profile.defaultHarnessId, providerId: profile.defaultProviderId, modelId: profile.defaultModelId, modelSource: profile.defaultModelSource })}` : ""}
          </p>
        </div>
        <div className="pc-head-actions">
          <button type="button" className="btn-secondary" onClick={() => setSettingsOpen(true)}>
            <ShieldCheck size={14} />
            授权 {profile?.authorizedWorkspaceIds.length ?? 0} 个项目 · {profile?.permissionCap === "read_only" ? "只读" : "标准"}
          </button>
          <button type="button" className="btn-primary" onClick={() => setSettingsOpen(true)}>
            <Settings2 size={14} />
            助手设置
          </button>
        </div>
      </header>

      {usage && (
        <div className="pc-summary-strip" style={{ display: "flex", gap: 16, padding: "8px 20px", fontSize: "var(--ui-font-sm)", opacity: 0.85 }}>
          <span>今日 Token：{usage.totalTokens}{profile?.dailyTokenBudget ? ` / ${profile.dailyTokenBudget}` : ""}</span>
          <span>调用：{usage.calls}{profile?.dailyCallBudget ? ` / ${profile.dailyCallBudget}` : ""}</span>
          <span>主动守望：{usage.proactiveRuns}{profile ? ` / ${profile.proactiveDailyCap}` : ""}</span>
          {usage.costIncomplete
            ? (
              <span>
                {(usage.knownCostUsd ?? 0) > 0
                  ? `已知成本：≥ $${(usage.knownCostUsd ?? 0).toFixed(2)}（部分未知）`
                  : "成本不完整（部分调用未知）"}
                {profile?.dailyCostBudgetUsd ? ` / $${profile.dailyCostBudgetUsd.toFixed(2)}` : ""}
              </span>
            )
            : usage.costUsd !== null && <span>成本：${usage.costUsd.toFixed(2)}{profile?.dailyCostBudgetUsd ? ` / $${profile.dailyCostBudgetUsd.toFixed(2)}` : ""}</span>}
          {usage.exceeded && <span style={{ color: "var(--danger, #c43e3b)" }}>已达预算上限</span>}
        </div>
      )}

      <div className="bots-mode-switch" role="tablist" aria-label="个人助手空间" style={{ margin: "0 20px 12px" }}>
        <button type="button" role="tab" aria-selected={tab === "topics"} onClick={() => setTab("topics")}>
          <MessageSquare size={14} /> 话题与底座 ({topics.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === "memory"} onClick={() => setTab("memory")}>
          <Sparkles size={14} /> 记忆 ({memories.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === "watches"} onClick={() => setTab("watches")}>
          <Clock3 size={14} /> 跟进与提醒 ({watches.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === "drafts"} onClick={() => setTab("drafts")}>
          <CheckCircle2 size={14} /> 活动与待确认 {pendingDraftCount > 0 ? `(${pendingDraftCount})` : ""}
        </button>
      </div>

      <div style={{ padding: "0 20px 24px", overflow: "auto", flex: 1 }}>
        {tab === "topics" && (
          <div>
            <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
              <input
                value={newTopicTitle}
                onChange={(e) => setNewTopicTitle(e.target.value)}
                placeholder="新话题标题…"
                style={{ minWidth: 200 }}
              />
              <select value={newTopicWorkspaceId} onChange={(e) => setNewTopicWorkspaceId(e.target.value)}>
                <option value="">不绑定项目（仅个人记忆）</option>
                {authorizedWorkspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>绑定：{ws.name}</option>
                ))}
              </select>
              <button type="button" className="btn-primary" onClick={() => void handleCreateTopic()}>
                <Plus size={14} /> 新建话题
              </button>
            </div>
            <div className="pc-list">
              {topics.map((topic) => {
                const defaultSpec: AssistantEngineSpec | null = profile
                  ? {
                      harnessId: profile.defaultHarnessId,
                      providerId: profile.defaultProviderId,
                      modelId: profile.defaultModelId,
                      modelSource: profile.defaultModelSource,
                    }
                  : null;
                const nextSpec = topic.nextEngine ?? topic.queuedEngine ?? topic.overrideEngine ?? defaultSpec;
                const runningSpec = topic.runningEngine ?? null;
                const lastSpec = topic.lastExecutedEngine ?? null;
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
                  <div key={topic.sessionId} className="pc-list-row" style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 0", borderBottom: "1px solid var(--border, #e5e8e6)" }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <strong>{topic.title}{topic.topicKind === "home" ? "（主对话）" : ""}</strong>
                      <div style={{ fontSize: "var(--ui-font-sm)", opacity: 0.75 }}>
                        {primaryText}
                        {secondaryText && (
                          <span style={{ marginLeft: 8, color: "var(--accent, #276c5a)" }}>
                            {secondaryText}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: "var(--ui-font-sm)", opacity: 0.65 }}>
                        {topic.workspaceId ? `绑定项目：${workspaceMap.get(topic.workspaceId) ?? topic.workspaceId}` : "未绑定项目（仅读取个人记忆）"}
                      </div>
                    </div>
                    {(topic.overrideEngine || topic.queuedEngine) && (
                      <button type="button" className="btn-secondary" onClick={() => void handleClearEngine(topic.sessionId)}>
                        <RotateCcw size={13} /> 恢复助手默认
                      </button>
                    )}
                    <button type="button" className="btn-primary" onClick={() => void openTopic(topic.sessionId)}>
                      进入对话
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {tab === "memory" && (
          <div>
            <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
              <input
                value={memoryQuery}
                onChange={(e) => setMemoryQuery(e.target.value)}
                placeholder="FTS 搜索记忆…"
                style={{ flex: 1 }}
              />
            </div>
            <form onSubmit={handleAddMemory} style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
              <select value={newMemoryKind} onChange={(e) => setNewMemoryKind(e.target.value as AssistantMemoryKind)}>
                <option value="rule">规则</option>
                <option value="fact">事实</option>
                <option value="experience">项目经验</option>
              </select>
              <select value={newMemoryScope} onChange={(e) => setNewMemoryScope(e.target.value)}>
                <option value="personal">个人（跨话题共享）</option>
                {authorizedWorkspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>项目：{ws.name}</option>
                ))}
              </select>
              <input value={newMemoryTitle} onChange={(e) => setNewMemoryTitle(e.target.value)} placeholder="标题" />
              <input value={newMemoryContent} onChange={(e) => setNewMemoryContent(e.target.value)} placeholder="内容（自动拦截密钥）" style={{ flex: 1, minWidth: 180 }} />
              <button type="submit" className="btn-primary"><Plus size={14} /> 添加</button>
            </form>
            {memories.length === 0 ? (
              <p style={{ opacity: 0.7 }}>暂无匹配记忆。</p>
            ) : (
              memories.map((mem) => {
                const isEditing = editingMemory?.id === mem.id;
                return (
                <div key={mem.id} style={{ display: "flex", gap: 10, padding: "10px 0", borderBottom: "1px solid var(--border, #e5e8e6)" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {isEditing ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div style={{ display: "flex", gap: 6 }}>
                          <select
                            aria-label="编辑记忆类型"
                            value={editingMemory.kind}
                            onChange={(e) => setEditingMemory({ ...editingMemory, kind: e.target.value as AssistantMemoryKind })}
                          >
                            <option value="rule">规则</option>
                            <option value="fact">事实</option>
                            <option value="experience">项目经验</option>
                          </select>
                          <input
                            aria-label="编辑记忆标题"
                            value={editingMemory.title}
                            onChange={(e) => setEditingMemory({ ...editingMemory, title: e.target.value })}
                            style={{ flex: 1 }}
                          />
                        </div>
                        <textarea
                          aria-label="编辑记忆内容"
                          rows={2}
                          value={editingMemory.content}
                          onChange={(e) => setEditingMemory({ ...editingMemory, content: e.target.value })}
                        />
                        <div style={{ display: "flex", gap: 6 }}>
                          <button type="button" className="btn-primary" onClick={() => void handleSaveEditMemory()}>保存</button>
                          <button type="button" className="btn-secondary" onClick={() => setEditingMemory(null)}>取消</button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <strong>{mem.pinned ? "⌖ " : ""}{mem.title}</strong>
                        <div style={{ fontSize: "var(--ui-font-md)", opacity: 0.85 }}>{mem.content}</div>
                        <div style={{ fontSize: "var(--ui-font-xs)", opacity: 0.6 }}>
                          {mem.kind} · {mem.scope === "personal" ? "个人" : `项目：${workspaceMap.get(mem.scope) ?? mem.scope}`} · v{mem.revision}
                        </div>
                      </>
                    )}
                  </div>
                  {!isEditing && (
                    <>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setEditingMemory({ id: mem.id, title: mem.title, content: mem.content, kind: mem.kind, revision: mem.revision })}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => void apiClient.updateAssistantMemory(mem.id, { pinned: !mem.pinned, expectedRevision: mem.revision }).then(() => loadMemoriesOnly(memoryQuery)).catch((err) => pushToast(err instanceof Error ? err.message : "固定状态更新失败", "error"))}
                      >
                        <Pin size={13} /> {mem.pinned ? "取消固定" : "固定"}
                      </button>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => void apiClient.deleteAssistantMemory(mem.id).then(() => loadMemoriesOnly(memoryQuery)).catch((err) => pushToast(err instanceof Error ? err.message : "删除记忆失败", "error"))}
                      >
                        <Trash2 size={13} /> 删除
                      </button>
                    </>
                  )}
                </div>
                );
              })
            )}
          </div>
        )}

        {tab === "watches" && (
          <div>
            {watches.length === 0 ? (
              <p style={{ opacity: 0.7 }}>暂无条件守望或周期检查计划。在对话中直接说“下一版发布后提醒我”即可创建。</p>
            ) : (
              watches.map((w) => {
                const statusLabel = resolveWatchStatusLabel(w, profile?.proactiveEnabled ?? true);
                const formattedDue = formatWatchNextDue(w.nextDueAt, w.timezone);
                return (
                <div key={w.id} style={{ display: "flex", gap: 10, alignItems: "center", padding: "10px 0", borderBottom: "1px solid var(--border, #e5e8e6)" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <strong>{w.title}</strong>
                    <div style={{ fontSize: "var(--ui-font-sm)", opacity: 0.8 }}>{w.prompt}</div>
                    <div style={{ fontSize: "var(--ui-font-xs)", opacity: 0.6 }}>
                      {statusLabel} · {w.kind === "watch" ? "条件守望" : "周期计划"} · {w.checkMode === "lightweight_probe" ? "轻量探针" : "完整轮次"} · 停止策略：{w.stopPolicy} · 游标代次：{w.cursorGeneration}
                      {formattedDue ? ` · 下次：${formattedDue}` : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void apiClient.updateAssistantWatch(w.id, { enabled: !w.enabled, expectedRevision: w.revision }).then(loadAll)}
                  >
                    {w.enabled ? "暂停" : "启用"}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void apiClient.deleteAssistantWatch(w.id).then(loadAll)}
                  >
                    删除
                  </button>
                </div>
                );
              })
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
          <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
            <section aria-label="待确认草案">
              <h4 style={{ margin: "0 0 8px", fontSize: "var(--ui-font-md)" }}>待确认草案（{pendingDrafts.length}）</h4>
              {pendingDrafts.length === 0 ? (
                <p style={{ opacity: 0.7, margin: 0 }}>暂无待确认草案。</p>
              ) : (
                pendingDrafts.map((d) => (
                  <div key={d.id} style={{ padding: "12px 0", borderBottom: "1px solid var(--border, #e5e8e6)" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <strong>{d.title}</strong>
                      <span style={{ fontSize: "var(--ui-font-sm)", opacity: 0.7 }}>{d.status} · v{d.revision}</span>
                    </div>
                    <div style={{ fontSize: "var(--ui-font-sm)", opacity: 0.8, margin: "4px 0" }}>{d.summary}</div>
                    <div style={{ fontSize: "var(--ui-font-xs)", opacity: 0.6, marginBottom: 8 }}>幂等键：{d.idempotencyKey}</div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      {d.draftKind === "project_task" && (
                        <select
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
                        className="btn-primary"
                        disabled={d.draftKind === "project_task" && !(selectedDraftWorkspace[d.id] ?? d.workspaceId ?? "").trim()}
                        onClick={() => void handleConfirmDraft(d)}
                      >
                        {d.draftKind === "project_task" ? "确认并执行" : "确认并启用"}
                      </button>
                      <button type="button" className="btn-secondary" onClick={() => void handleCancelDraft(d)}>
                        取消
                      </button>
                    </div>
                  </div>
                ))
              )}
            </section>

            <section aria-label="已确认与交办任务">
              <h4 style={{ margin: "0 0 8px", fontSize: "var(--ui-font-md)" }}>已确认与交办任务（{confirmedTaskDrafts.length}）</h4>
              {confirmedTaskDrafts.length === 0 ? (
                <p style={{ opacity: 0.7, margin: 0 }}>暂无已交办的项目任务记录。</p>
              ) : (
                <>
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
                    <div key={d.id} style={{ padding: "10px 0", borderBottom: "1px solid var(--border, #e5e8e6)" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <strong>{d.title}</strong>
                        <span style={{ fontSize: "var(--ui-font-xs)", opacity: 0.7 }}>
                          {statusLabel} · v{d.revision}
                        </span>
                      </div>
                      <div style={{ fontSize: "var(--ui-font-sm)", opacity: 0.8, marginTop: 4 }}>{d.summary}</div>
                      <div style={{ fontSize: "var(--ui-font-xs)", opacity: 0.6, marginTop: 4 }}>
                        项目：{d.workspaceId ? (workspaceMap.get(d.workspaceId) ?? d.workspaceId) : "未指定"}
                        {d.resultEntityId ? ` · 任务 ID：${d.resultEntityId}` : ""}
                      </div>
                    </div>
                    );
                  })}
                  {confirmedTaskDrafts.length > visibleTaskCount && (
                    <div style={{ paddingTop: 10 }}>
                      <button
                        type="button"
                        className="btn-secondary"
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

            <section aria-label="持续跟进中">
              <h4 style={{ margin: "0 0 8px", fontSize: "var(--ui-font-md)" }}>持续跟进中（{activeWatches.length}）</h4>
              {activeWatches.length === 0 ? (
                <p style={{ opacity: 0.7, margin: 0 }}>暂无运行中的守望或周期提醒。</p>
              ) : (
                activeWatches.map((w) => {
                  const statusLabel = resolveWatchStatusLabel(w, profile?.proactiveEnabled ?? true);
                  const formattedDue = formatWatchNextDue(w.nextDueAt, w.timezone);
                  return (
                    <div key={`active-${w.id}`} style={{ padding: "8px 0", borderBottom: "1px solid var(--border, #e5e8e6)" }}>
                      <strong>{w.title}</strong>
                      <div style={{ fontSize: "var(--ui-font-xs)", opacity: 0.7, marginTop: 2 }}>
                        {statusLabel}{formattedDue ? ` · 下次：${formattedDue}` : ""}
                      </div>
                    </div>
                  );
                })
              )}
            </section>

            <section aria-label="最近交付与历史记录">
              <h4 style={{ margin: "0 0 8px", fontSize: "var(--ui-font-md)" }}>最近交付与历史记录（{deliveredWatches.length + historicalDrafts.length}）</h4>
              {deliveredWatches.length === 0 && historicalDrafts.length === 0 ? (
                <p style={{ opacity: 0.7, margin: 0 }}>暂无已交付记录。</p>
              ) : (
                <>
                  {deliveredWatches.map((w) => (
                    <div key={`delivered-${w.id}`} style={{ padding: "8px 0", borderBottom: "1px solid var(--border, #e5e8e6)" }}>
                      <strong>{w.title}</strong>
                      <div style={{ fontSize: "var(--ui-font-xs)", opacity: 0.7, marginTop: 2 }}>
                        {String(w.lastResult?.summary ?? "已执行")} · {resolveWatchStatusLabel(w, profile?.proactiveEnabled ?? true)}
                      </div>
                    </div>
                  ))}
                  {historicalDrafts.map((d) => (
                    <div key={`hist-${d.id}`} style={{ padding: "8px 0", borderBottom: "1px solid var(--border, #e5e8e6)" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <strong>{d.title}</strong>
                        <span style={{ fontSize: "var(--ui-font-xs)", opacity: 0.7 }}>{d.status} · v{d.revision}</span>
                      </div>
                      <div style={{ fontSize: "var(--ui-font-xs)", opacity: 0.6, marginTop: 2 }}>幂等键：{d.idempotencyKey}</div>
                    </div>
                  ))}
                </>
              )}
            </section>
          </div>
          );
        })()}
      </div>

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
