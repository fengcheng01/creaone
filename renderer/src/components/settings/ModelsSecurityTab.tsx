/**
 * 设置中心 Tab 2：模型供应商配置、拉取最新模型列表、Magpie 本地路由管理与钥匙串安全
 */

import { Circle, CircleAlert, CircleCheck, Folder, ShieldCheck, ShieldX } from "lucide-react";
import { Select } from "../ui/Select";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApiType,
  DefaultPermissionMode,
  DesktopConfig,
  DiscoveredModelItem,
  ExplicitReasoningLevel,
  ModelCheckReport,
  ModelProvider,
  ProcessMemoryDiagnostic,
  UtilityModelCandidate,
  UtilityModelState,
  VisionCheckReport
} from "../../types/contract";
import { apiClient } from "../../api/client";
import { DatabaseStorage } from "./DatabaseStorage";
import { confirmAction } from "../../utils/appDialog";
import { ModelCheckPanel } from "./ModelCheckPanel";
import { VisionCheckPanel } from "./VisionCheckPanel";
import {
  formatVisionCapabilityBadge,
  modelCheckKey,
  providerCheckTarget,
  recordModelCheck,
  recordUtilityModelCheck,
  recordUtilityVisionCheck,
  recordVisionCheck,
  utilityTargetCheckKey,
  visionCheckStatusView
} from "../../utils/modelCheck";
import { MODEL_PROVIDER_PRESETS, type ModelProviderPreset } from "../../data/modelPresets";
import {
  DEFAULT_PERMISSION_MODE_OPTIONS,
  FORCE_CONFIRM_GUARDRAILS,
  HARD_DENY_GUARDRAILS,
  normalizeDefaultPermissionMode
} from "../../utils/permissions";
import { DEFAULT_TRAY_LOW_MEMORY } from "../../types/contract";
import {
  formatContextWindowTag,
  isMagpieModelProvider,
  shouldShowMagpie
} from "../../utils/telemetry";
import {
  formatContextWindowSourceLabel,
  formatContextWindowTooltip,
  parseContextWindowOverrideInput,
  resolveContextWindow
} from "../../utils/modelContext";
import { buildModelKey, useWorkbench } from "../../stores/workbench";
import { ComputerUseCard } from "./ComputerUseCard";
import { formatProcessMemoryDiagnostic } from "../../../../common/process-diagnostics";
import {
  EXPLICIT_REASONING_LEVELS,
  normalizeExplicitReasoningLevels
} from "../../../../common/reasoning-capabilities";
import { REASONING_LABELS } from "../../utils/reasoning";
import {
  normalizeDefaultHarnessId,
  resolveDefaultHarnessId,
  resolveHarnessDisplayMeta
} from "../../utils/harness";

/** 判断 API Base URL 是否为本机回环地址（Magpie / Ollama 等可免真实 Key） */
function isLoopbackBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(\/|$)/i.test(trimmed);
  }
}

/** 拆解逗号/换行分隔的模型列表为去重数组 */
function parseModelIdList(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[,，\n]/)) {
    const id = part.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

function utilityConnectionKey(candidate: UtilityModelCandidate): string {
  return candidate.target.connectionId
    ? `connection:${candidate.target.connectionId}`
    : `provider:${candidate.target.providerId}`;
}

function formatProcessMemory(bytes: number): string {
  return `${(Math.max(0, bytes) / 1024 / 1024).toFixed(1)} MiB`;
}

/** 复用的可搜索多选模型 Chip 面板 */
const DiscoveredModelPicker: React.FC<{
  items: DiscoveredModelItem[];
  selectedIds: string[];
  onToggleId: (id: string) => void;
  onSelectAll: (ids: string[]) => void;
  onClearAll: () => void;
  onClose?: () => void;
  footerActions?: React.ReactNode;
}> = ({
  items,
  selectedIds,
  onToggleId,
  onSelectAll,
  onClearAll,
  onClose,
  footerActions
}) => {
  const [query, setQuery] = useState("");
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.id.toLowerCase().includes(q) ||
        item.displayName.toLowerCase().includes(q) ||
        (item.ownedBy ?? "").toLowerCase().includes(q)
    );
  }, [items, query]);

  return (
    <div className="discover-panel">
      <div className="discover-head">
        <input
          type="text"
          className="form-input discover-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索模型 ID、显示名称或来源…"
        />
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <button
            type="button"
            className="btn btn-subtle"
            style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
            onClick={() => onSelectAll(filtered.map((m) => m.id))}
          >
            全选当前 ({filtered.length})
          </button>
          <button
            type="button"
            className="btn btn-subtle"
            style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
            onClick={onClearAll}
          >
            清空已选
          </button>
          {onClose && (
            <button
              type="button"
              className="icon-btn"
              style={{ padding: "2px 6px", fontSize: "var(--ui-font-xs)" }}
              onClick={onClose}
            >
              收起
            </button>
          )}
        </div>
      </div>

      {filtered.length === 0 ? (
        <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-muted)", padding: "6px 2px" }}>
          无匹配模型，请调整筛选关键词。
        </div>
      ) : (
        <div className="discover-chips">
          {filtered.map((item) => {
            const active = selectedSet.has(item.id);
            const hasFriendly = item.displayName && item.displayName !== item.id;
            return (
              <button
                key={item.id}
                type="button"
                className={`model-chip ${active ? "selected" : ""}`}
                onClick={() => onToggleId(item.id)}
                title={[item.displayName, item.id, item.ownedBy].filter(Boolean).join(" · ")}
              >
                <span className="chip-check">{active ? "✓" : "+"}</span>
                {item.isRoutingGroup && <span className="routing-badge">路由组</span>}
                <span className="chip-id">{hasFriendly ? item.displayName : item.id}</span>
                {hasFriendly && <span className="chip-sub">{item.id}</span>}
                {typeof item.contextWindow === "number" && item.contextWindow > 0 && (
                  <span className="chip-sub" title="由模型发现接口上报的上下文窗口">
                    发现值 {formatContextWindowTag(item.contextWindow)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {footerActions && (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginTop: 4 }}>
          <span style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
            已选 {selectedIds.length} 个模型
          </span>
          <div style={{ display: "flex", gap: 6 }}>{footerActions}</div>
        </div>
      )}
    </div>
  );
};

export const ModelsSecurityTab: React.FC = () => {
  const {
    settingsTab,
    models,
    discoveredContextWindows,
    modelContextWindows,
    modelContextWindowsLoaded,
    refreshModelContextWindows,
    setModelContextWindowOverride,
    clearAllDrafts,
    upsertModel,
    setModelReasoning,
    deleteModel,
    testModel,
    discoverModels,
    magpieStatus,
    refreshMagpieStatus,
    syncMagpieModels,
    harnesses,
    agentConfig,
    saveAgentConfig,
    desktopConfig,
    savingTrayLowMemory,
    saveTrayLowMemory,
    pushToast
  } = useWorkbench();

  // 模型上下文窗口覆盖输入草稿与保存态（key = providerId::modelId）
  const [ctxOverrideDrafts, setCtxOverrideDrafts] = useState<Record<string, string>>({});
  const [savingCtxKey, setSavingCtxKey] = useState<string | null>(null);
  const [editingCtxKey, setEditingCtxKey] = useState<string | null>(null);
  const [utilityModelState, setUtilityModelState] = useState<UtilityModelState | null>(null);
  const [utilitySupplierKey, setUtilitySupplierKey] = useState("");
  const [utilityModelId, setUtilityModelId] = useState("");
  const [savingUtility, setSavingUtility] = useState(false);
  const [testingUtilityKey, setTestingUtilityKey] = useState<string | null>(null);
  const [testingUtilityVisionKey, setTestingUtilityVisionKey] = useState<string | null>(null);
  const [utilityTestResults, setUtilityTestResults] = useState<Record<string, ModelCheckReport>>({});
  const [utilityVisionResults, setUtilityVisionResults] = useState<Record<string, VisionCheckReport>>({});
  const currentUtilityKeyRef = useRef("");
  const providerConfigEpochRef = useRef(0);

  const [savingDefaultPerm, setSavingDefaultPerm] = useState(false);
  const currentDefaultPermission = normalizeDefaultPermissionMode(agentConfig.defaultPermissionMode);
  const [savingDefaultHarness, setSavingDefaultHarness] = useState(false);
  const currentDefaultHarness = normalizeDefaultHarnessId(agentConfig.defaultHarnessId);
  const resolvedDefaultHarness = resolveDefaultHarnessId(currentDefaultHarness, harnesses);
  const resolvedDefaultHarnessLabel = resolveHarnessDisplayMeta(resolvedDefaultHarness, harnesses).shortLabel;
  const [savingBackgroundSummary, setSavingBackgroundSummary] = useState(false);
  const backgroundSummaryEnabled = agentConfig.backgroundSummaryEnabled === true;

  const handleSelectDefaultPermission = async (mode: DefaultPermissionMode) => {
    if (savingDefaultPerm || mode === currentDefaultPermission) return;
    // 首次把“完整访问”设为新会话默认时，明确提示作用范围与旧会话不受影响。
    if (mode === "full" && currentDefaultPermission !== "full" && !(await confirmAction({
      title: "将「完整访问」设为新会话默认？",
      description: "之后新建的会话会自动放行非红线操作（含常规复合命令、构建测试、跨目录读写与已启用 MCP），绝对红线仍直接拒绝。已存在的会话保持各自当前权限，不会自动升级。",
      confirmLabel: "确定继续",
      tone: "danger",
    }))) {
      return;
    }
    setSavingDefaultPerm(true);
    try {
      await saveAgentConfig({ defaultPermissionMode: mode });
    } finally {
      setSavingDefaultPerm(false);
    }
  };

  // ---------------- 托盘低内存 ----------------
  const savedTray = desktopConfig?.trayLowMemory ?? DEFAULT_TRAY_LOW_MEMORY;
  const [trayDraft, setTrayDraft] = useState<NonNullable<DesktopConfig["trayLowMemory"]>>(savedTray);
  useEffect(() => {
    setTrayDraft({ enabled: savedTray.enabled, delaySeconds: savedTray.delaySeconds });
  }, [savedTray.enabled, savedTray.delaySeconds]);
  const trayDirty = trayDraft.enabled !== savedTray.enabled || trayDraft.delaySeconds !== savedTray.delaySeconds;
  const handleSaveTrayLowMemory = async (event: React.FormEvent) => {
    event.preventDefault();
    await saveTrayLowMemory(trayDraft);
  };

  // ---------------- 按需进程内存诊断 ----------------
  const [processDiagnostic, setProcessDiagnostic] = useState<ProcessMemoryDiagnostic | null>(null);
  const [samplingProcesses, setSamplingProcesses] = useState(false);
  const sampleProcessMemory = async (notifyFailure = true): Promise<ProcessMemoryDiagnostic | null> => {
    const diagnose = window.creaoneHost?.diagnoseProcesses;
    if (!diagnose) {
      if (notifyFailure) pushToast("进程内存诊断仅在桌面端可用", "error");
      return null;
    }
    setSamplingProcesses(true);
    try {
      const result = await diagnose();
      setProcessDiagnostic(result);
      return result;
    } catch (error) {
      if (notifyFailure) {
        pushToast(error instanceof Error ? error.message : "读取进程占用失败", "error");
      }
      return null;
    } finally {
      setSamplingProcesses(false);
    }
  };
  const handleCopyProcessDiagnostic = async () => {
    const result = processDiagnostic ?? await sampleProcessMemory(false);
    if (!result) {
      pushToast("无法获取进程占用，请稍后重试", "error");
      return;
    }
    const text = formatProcessMemoryDiagnostic(result);
    try {
      let copied = true;
      if (window.creaoneHost?.copyText) {
        copied = await window.creaoneHost.copyText(text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      pushToast(copied ? "已复制进程内存诊断" : "复制失败", copied ? undefined : "error");
    } catch {
      pushToast("复制失败", "error");
    }
  };

  // ---------------- Magpie 路由管理状态 ----------------
  const [probingMagpie, setProbingMagpie] = useState(false);
  const [magpieManageOpen, setMagpieManageOpen] = useState(false);
  const [magpieSearch, setMagpieSearch] = useState("");
  const [selectedMagpieIds, setSelectedMagpieIds] = useState<string[]>([]);
  const [magpieIsDefault, setMagpieIsDefault] = useState(true);
  const [syncingMagpie, setSyncingMagpie] = useState(false);

  // ---------------- 新增/编辑模型供应商表单状态 ----------------
  const [modelFormOpen, setModelFormOpen] = useState(false);
  const [editingModelId, setEditingModelId] = useState<string | undefined>(undefined);
  const [selectedPresetId, setSelectedPresetId] = useState<string>("deepseek");
  const [presetHint, setPresetHint] = useState<string>("");
  const [providerName, setProviderName] = useState("");
  const [apiType, setApiType] = useState<ApiType>("openai-compatible");
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:3425/v1");
  const [apiKey, setApiKey] = useState("");
  const [modelsText, setModelsText] = useState("");
  const [isDefaultModel, setIsDefaultModel] = useState(false);
  const [savingModel, setSavingModel] = useState(false);

  // 表单内模型拉取状态
  const [discoveringForm, setDiscoveringForm] = useState(false);
  const [formDiscoveredModels, setFormDiscoveredModels] = useState<DiscoveredModelItem[] | null>(null);

  // 模型测试：结果按被测身份（连接、协议、模型、地址）存放，换一个选择就不会沿用旧结果
  const [testModels, setTestModels] = useState<Record<string, string>>({});
  const [testResults, setTestResults] = useState<Record<string, ModelCheckReport>>({});
  const [visionTestResults, setVisionTestResults] = useState<Record<string, VisionCheckReport>>({});
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testingVisionKey, setTestingVisionKey] = useState<string | null>(null);
  const [refreshingProviderId, setRefreshingProviderId] = useState<string | null>(null);
  const [cardDiscoveredMap, setCardDiscoveredMap] = useState<
    Record<string, { items: DiscoveredModelItem[]; selected: string[] }>
  >({});
  const [savingCardId, setSavingCardId] = useState<string | null>(null);
  const [savingReasoningKeys, setSavingReasoningKeys] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (settingsTab !== "models") return;
    let active = true;
    void apiClient.getUtilityModelState().then((state) => {
      if (!active) return;
      setUtilityModelState(state);
      if (state.selection) {
        const candidate = state.candidates.find(
          item =>
            item.target.providerId === state.selection?.providerId &&
            item.target.modelId === state.selection?.modelId &&
            (item.target.connectionId ?? "") === (state.selection?.connectionId ?? "")
        );
        setUtilitySupplierKey(candidate ? utilityConnectionKey(candidate) : "");
        setUtilityModelId(state.selection.modelId);
      } else {
        setUtilitySupplierKey("");
        setUtilityModelId("");
      }
    }).catch(() => {
      if (active) setUtilityModelState(null);
    });
    return () => {
      active = false;
    };
  }, [models, settingsTab]);

  /** 打开模型设置 Tab 时自动探测本机 Magpie 状态并拉取最新上下文窗口解析清单 */
  useEffect(() => {
    if (settingsTab !== "models") return;
    let mounted = true;
    setProbingMagpie(true);
    void refreshModelContextWindows();
    void refreshMagpieStatus(true).finally(() => {
      if (mounted) setProbingMagpie(false);
    });
    return () => {
      mounted = false;
    };
  }, [refreshMagpieStatus, refreshModelContextWindows, settingsTab]);

  // 过期缓存会先返回上次结果并触发后台复检；设置页保持打开时等待结果自动回填。
  useEffect(() => {
    if (settingsTab !== "models" || !magpieStatus?.refreshing) return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = () => {
      timer = window.setTimeout(async () => {
        if (cancelled) return;
        const next = await refreshMagpieStatus(true);
        if (!cancelled && next?.refreshing) poll();
      }, 800);
    };
    poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [magpieStatus?.refreshing, refreshMagpieStatus, settingsTab]);

  /** 解析指定供应商下某模型的当前上下文窗口与来源 */
  const resolveProviderModelContext = (providerId: string, modelId: string) => {
    const key = buildModelKey(providerId, modelId);
    const serverItem = modelContextWindows[key];
    if (serverItem) {
      return {
        resolution: serverItem,
        offlineEstimated: false
      };
    }
    const providerDefaultItem = modelContextWindows[buildModelKey(providerId, "*")];
    const providerDefault =
      providerDefaultItem && providerDefaultItem.source === "user"
        ? providerDefaultItem.tokens
        : undefined;
    const magpieInfo = magpieStatus?.models.find((item) => item.id === modelId);
    const discovered = magpieInfo
      ? {
          totalContextWindow: magpieInfo.contextWindow,
          maxInputTokens: magpieInfo.maxInputTokens,
          maxOutputTokens: magpieInfo.maxOutputTokens,
          theoreticalMaxContextWindow: magpieInfo.theoreticalMaxContextWindow,
          routingKind: magpieInfo.routingKind,
          routingCapacityConfidence: magpieInfo.routingCapacityConfidence
        }
      : discoveredContextWindows[key] ?? discoveredContextWindows[modelId];
    return {
      resolution: resolveContextWindow({
        modelId,
        providerDefault,
        discovered
      }),
      offlineEstimated: !modelContextWindowsLoaded
    };
  };

  const handleSaveContextOverride = async (providerId: string, modelId: string) => {
    const key = buildModelKey(providerId, modelId);
    const raw = ctxOverrideDrafts[key] ?? "";
    const parsed = parseContextWindowOverrideInput(raw);
    if (!parsed.ok) {
      pushToast(parsed.error, "error");
      return;
    }
    setSavingCtxKey(key);
    try {
      const updated = await setModelContextWindowOverride(providerId, modelId, parsed.tokens);
      if (updated) {
        setCtxOverrideDrafts((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        setEditingCtxKey(null);
      }
    } finally {
      setSavingCtxKey(null);
    }
  };

  const handleResetContextOverride = async (providerId: string, modelId: string) => {
    const key = buildModelKey(providerId, modelId);
    setSavingCtxKey(key);
    try {
      const updated = await setModelContextWindowOverride(providerId, modelId, 0);
      if (updated) {
        setCtxOverrideDrafts((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
        setEditingCtxKey(null);
      }
    } finally {
      setSavingCtxKey(null);
    }
  };

  const utilitySupplierOptions = useMemo(() => {
    const suppliers = new Map<string, { key: string; label: string; kind: "provider" | "shared" }>();
    for (const candidate of utilityModelState?.candidates ?? []) {
      const key = utilityConnectionKey(candidate);
      if (suppliers.has(key)) continue;
      suppliers.set(key, {
        key,
        kind: candidate.kind,
        label: candidate.connectionName
          ? `${candidate.providerName} · ${candidate.connectionName}`
          : candidate.providerName
      });
    }
    return [...suppliers.values()];
  }, [utilityModelState]);

  const utilityModelOptions = useMemo(
    () => (utilityModelState?.candidates ?? []).filter(
      candidate => utilityConnectionKey(candidate) === utilitySupplierKey
    ),
    [utilityModelState, utilitySupplierKey]
  );

  const selectedUtilityCandidate = utilityModelOptions.find(
    candidate => candidate.target.modelId === utilityModelId
  );
  const currentUtilityCheckKey = selectedUtilityCandidate
    ? utilityTargetCheckKey(selectedUtilityCandidate.target)
    : "";
  currentUtilityKeyRef.current = currentUtilityCheckKey;
  const utilityTestReport = currentUtilityCheckKey ? utilityTestResults[currentUtilityCheckKey] : undefined;
  const utilityVisionReport = currentUtilityCheckKey ? utilityVisionResults[currentUtilityCheckKey] : undefined;
  const testingUtility = Boolean(currentUtilityCheckKey && testingUtilityKey === currentUtilityCheckKey);
  const testingUtilityVision = Boolean(currentUtilityCheckKey && testingUtilityVisionKey === currentUtilityCheckKey);

  const handleSaveUtilityModel = async () => {
    if (!selectedUtilityCandidate) {
      pushToast("请选择供应商和具体辅助模型", "error");
      return;
    }
    setSavingUtility(true);
    try {
      const next = await apiClient.setUtilityModel(selectedUtilityCandidate.target);
      setUtilityModelState(next);
      setUtilitySupplierKey(utilityConnectionKey(selectedUtilityCandidate));
      setUtilityModelId(selectedUtilityCandidate.target.modelId);
      pushToast("全局辅助模型已保存");
    } finally {
      setSavingUtility(false);
    }
  };

  const handleClearUtilityModel = async () => {
    setSavingUtility(true);
    try {
      const next = await apiClient.clearUtilityModel();
      setUtilityModelState(next);
      setUtilitySupplierKey("");
      setUtilityModelId("");
      pushToast("已取消全局辅助模型配置");
    } finally {
      setSavingUtility(false);
    }
  };

  const handleTestUtilityModel = async () => {
    if (!selectedUtilityCandidate) return;
    const requestedTarget = selectedUtilityCandidate.target;
    const requestedKey = utilityTargetCheckKey(requestedTarget);
    const requestedEpoch = providerConfigEpochRef.current;
    setTestingUtilityKey(requestedKey);
    try {
      const report = await apiClient.testUtilityModel(requestedTarget);
      if (providerConfigEpochRef.current !== requestedEpoch) return;
      // 切换模型或连接后才返回的旧结果会被丢弃，不覆盖新选择，也不弹出过时提示。
      setUtilityTestResults(prev =>
        recordUtilityModelCheck(prev, requestedTarget, currentUtilityKeyRef.current, report)
      );
      if (currentUtilityKeyRef.current === requestedKey) {
        const passed = Object.values(report.phases).every(phase => phase.verdict === "passed");
        pushToast(passed ? "辅助模型连接测试通过" : "辅助模型连接测试未通过，请展开检查", passed ? undefined : "error");
      }
    } finally {
      setTestingUtilityKey(current => (current === requestedKey ? null : current));
    }
  };

  const handleTestUtilityModelVision = async () => {
    if (!selectedUtilityCandidate) return;
    const requestedTarget = selectedUtilityCandidate.target;
    const requestedKey = utilityTargetCheckKey(requestedTarget);
    const requestedEpoch = providerConfigEpochRef.current;
    setTestingUtilityVisionKey(requestedKey);
    try {
      const report = await apiClient.testUtilityModelVision(requestedTarget);
      if (providerConfigEpochRef.current !== requestedEpoch) return;
      setUtilityVisionResults(prev =>
        recordUtilityVisionCheck(prev, requestedTarget, currentUtilityKeyRef.current, report)
      );
      if (currentUtilityKeyRef.current === requestedKey) {
        const statusView = visionCheckStatusView(report.status);
        pushToast(`辅助模型图片检测：${statusView.label}`, statusView.tone === "ok" ? undefined : "error");
      }
      if (report.persisted) {
        void refreshModelContextWindows();
        void apiClient.getUtilityModelState().then(setUtilityModelState).catch(() => {});
      }
    } catch (error) {
      if (providerConfigEpochRef.current === requestedEpoch && currentUtilityKeyRef.current === requestedKey) {
        pushToast(error instanceof Error ? error.message : "图片能力检测失败", "error");
      }
    } finally {
      setTestingUtilityVisionKey(current => (current === requestedKey ? null : current));
    }
  };

  const currentMagpieProvider = useMemo(
    () => models.find(isMagpieModelProvider) ?? null,
    [models]
  );
  const showMagpie = shouldShowMagpie(magpieStatus, Boolean(currentMagpieProvider));
  const visibleProviderPresets = useMemo(
    () => MODEL_PROVIDER_PRESETS.filter((preset) => preset.id !== "magpie-router" || showMagpie),
    [showMagpie]
  );

  const magpieRoutingGroupsCount = useMemo(
    () => (magpieStatus?.models ?? []).filter((m) => m.isRoutingGroup).length,
    [magpieStatus]
  );
  const magpieRefreshing = probingMagpie || Boolean(magpieStatus?.refreshing);
  const magpieCheckedAtLabel = useMemo(() => {
    const checkedAt = Date.parse(magpieStatus?.checkedAt ?? "");
    return Number.isFinite(checkedAt)
      ? new Date(checkedAt).toLocaleTimeString("zh-CN", { hour12: false })
      : "";
  }, [magpieStatus?.checkedAt]);

  const filteredMagpieModels = useMemo(() => {
    const list = magpieStatus?.models ?? [];
    const q = magpieSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (item) =>
        item.id.toLowerCase().includes(q) ||
        item.displayName.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q) ||
        item.ownedBy.toLowerCase().includes(q)
    );
  }, [magpieStatus, magpieSearch]);

  const handleProbeMagpie = async () => {
    setProbingMagpie(true);
    try {
      await refreshMagpieStatus(false, true);
    } finally {
      setProbingMagpie(false);
    }
  };

  const handleToggleMagpieManager = async () => {
    if (magpieManageOpen) {
      setMagpieManageOpen(false);
      return;
    }
    let latest = magpieStatus;
    if (!latest) {
      setProbingMagpie(true);
      try {
        latest = await refreshMagpieStatus(true);
      } finally {
        setProbingMagpie(false);
      }
    }
    const available = latest?.models ?? [];
    if (currentMagpieProvider && currentMagpieProvider.models.length > 0) {
      setSelectedMagpieIds(currentMagpieProvider.models);
      setMagpieIsDefault(currentMagpieProvider.isDefault);
    } else {
      const groups = available.filter((m) => m.isRoutingGroup).map((m) => m.id);
      setSelectedMagpieIds(groups.length > 0 ? groups : available.slice(0, 4).map((m) => m.id));
      setMagpieIsDefault(models.length === 0);
    }
    setMagpieManageOpen(true);
  };

  const handleToggleMagpieModel = (id: string) => {
    setSelectedMagpieIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSyncMagpie = async () => {
    if (selectedMagpieIds.length === 0) {
      pushToast("请至少勾选一个 Magpie 模型或路由组", "error");
      return;
    }
    setSyncingMagpie(true);
    try {
      const ok = await syncMagpieModels({
        models: selectedMagpieIds,
        isDefault: magpieIsDefault,
        baseUrl: magpieStatus?.baseUrl
      });
      if (ok) {
        setMagpieManageOpen(false);
      }
    } finally {
      setSyncingMagpie(false);
    }
  };

  const handleCopyMagpieDashboard = async () => {
    const url = magpieStatus?.dashboardUrl || "http://127.0.0.1:3425";
    try {
      await navigator.clipboard.writeText(url);
      pushToast(`已复制 Magpie 控制台地址：${url}`);
    } catch {
      pushToast(`Magpie 控制台地址：${url}`);
    }
  };

  /* -------------------- 新增/编辑模型表单逻辑 -------------------- */
  const applyModelPreset = (preset: ModelProviderPreset) => {
    setSelectedPresetId(preset.id);
    setProviderName(preset.name);
    setApiType(preset.apiType);
    setBaseUrl(preset.baseUrl);
    setModelsText(preset.models.join(", "));
    setPresetHint(preset.hint ?? "");
    setFormDiscoveredModels(null);
  };

  const openNewModelForm = () => {
    setEditingModelId(undefined);
    const defaultPreset =
      MODEL_PROVIDER_PRESETS.find((p) => p.id === "deepseek") ?? MODEL_PROVIDER_PRESETS[0];
    applyModelPreset(defaultPreset);
    setApiKey("");
    setIsDefaultModel(models.length === 0);
    setFormDiscoveredModels(null);
    setModelFormOpen(true);
  };

  const openEditModelForm = (provider: ModelProvider) => {
    setEditingModelId(provider.id);
    setSelectedPresetId("custom");
    setPresetHint("");
    setProviderName(provider.name);
    setApiType(provider.apiType);
    setBaseUrl(provider.baseUrl);
    setApiKey("");
    setModelsText(provider.models.join(", "));
    setIsDefaultModel(provider.isDefault);
    setFormDiscoveredModels(null);
    setModelFormOpen(true);
  };

  const loopback = isLoopbackBaseUrl(baseUrl);
  const currentFormModelIds = useMemo(() => parseModelIdList(modelsText), [modelsText]);

  const handleDiscoverInForm = async () => {
    if (!baseUrl.trim()) {
      pushToast("请先填写 API Base URL", "error");
      return;
    }
    setDiscoveringForm(true);
    try {
      const res = await discoverModels({
        providerId: editingModelId,
        apiType,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined
      });
      if (res) {
        setFormDiscoveredModels(res.models);
      }
    } finally {
      setDiscoveringForm(false);
    }
  };

  const toggleFormModelId = (id: string) => {
    const exists = currentFormModelIds.includes(id);
    const next = exists
      ? currentFormModelIds.filter((item) => item !== id)
      : [...currentFormModelIds, id];
    setModelsText(next.join(", "));
  };

  const mergeFormModelIds = (idsToAdd: string[]) => {
    const merged = Array.from(new Set([...currentFormModelIds, ...idsToAdd]));
    setModelsText(merged.join(", "));
  };

  const handleSaveModel = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedModels = parseModelIdList(modelsText);
    if (!providerName.trim() || !baseUrl.trim() || parsedModels.length === 0) {
      pushToast("请完整填写供应商名称、API 地址和至少一个模型名", "error");
      return;
    }
    // 本机回环地址（如 Magpie / Ollama）允许留空 API Key
    if (!editingModelId && !apiKey.trim() && !loopback) {
      pushToast("新增远程模型供应商时必须提供 API Key", "error");
      return;
    }
    setSavingModel(true);
    try {
      const ok = await upsertModel({
        id: editingModelId,
        name: providerName.trim(),
        apiType,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        models: parsedModels,
        isDefault: isDefaultModel
      });
      if (ok) {
        setModelFormOpen(false);
        // 供应商配置（地址、协议或密钥）可能变了：递增配置版本并清理全部旧结果。
        providerConfigEpochRef.current += 1;
        setTestResults({});
        setVisionTestResults({});
        setUtilityTestResults({});
        setUtilityVisionResults({});
        void refreshModelContextWindows();
      }
    } finally {
      setSavingModel(false);
    }
  };

  /* -------------------- 已保存供应商卡片操作 -------------------- */
  const handleTestProvider = async (provider: ModelProvider, modelId: string) => {
    const key = modelCheckKey(providerCheckTarget(provider, modelId));
    const requestedEpoch = providerConfigEpochRef.current;
    setTestingKey(key);
    try {
      const res = await testModel(provider.id, modelId);
      if (providerConfigEpochRef.current !== requestedEpoch) return;
      // 结果只落在它自己的身份上：切换了模型之后才回来的旧结果不会盖到新的选择上。
      if (res) setTestResults((prev) => recordModelCheck(prev, key, res));
    } finally {
      setTestingKey(null);
    }
  };

  /** 用户主动触发的图片理解能力检测：使用程序合成小图，绝不读取屏幕或会话内容。 */
  const handleTestProviderVision = async (provider: ModelProvider, modelId: string) => {
    const key = modelCheckKey(providerCheckTarget(provider, modelId));
    const requestedEpoch = providerConfigEpochRef.current;
    setTestingVisionKey(key);
    try {
      const res = await apiClient.testModelVision(provider.id, modelId);
      if (providerConfigEpochRef.current !== requestedEpoch) return;
      setVisionTestResults((prev) => recordVisionCheck(prev, key, res));
      const statusView = visionCheckStatusView(res.status);
      pushToast(`图片能力检测：${statusView.label}`, statusView.tone === "ok" ? undefined : "error");
      if (res.persisted) {
        void refreshModelContextWindows();
        void apiClient.getUtilityModelState().then(setUtilityModelState).catch(() => {});
      }
    } catch (error) {
      if (providerConfigEpochRef.current === requestedEpoch) {
        pushToast(error instanceof Error ? error.message : "图片能力检测失败", "error");
      }
    } finally {
      setTestingVisionKey(null);
    }
  };

  const handleRefreshProviderModels = async (provider: ModelProvider) => {
    setRefreshingProviderId(provider.id);
    try {
      const res = await discoverModels({
        providerId: provider.id,
        apiType: provider.apiType,
        baseUrl: provider.baseUrl
      });
      if (res) {
        setCardDiscoveredMap((prev) => ({
          ...prev,
          [provider.id]: {
            items: res.models,
            selected: [...provider.models]
          }
        }));
      }
    } finally {
      setRefreshingProviderId(null);
    }
  };

  const handleToggleCardModel = (providerId: string, modelId: string) => {
    setCardDiscoveredMap((prev) => {
      const entry = prev[providerId];
      if (!entry) return prev;
      const exists = entry.selected.includes(modelId);
      const nextSelected = exists
        ? entry.selected.filter((x) => x !== modelId)
        : [...entry.selected, modelId];
      return {
        ...prev,
        [providerId]: { ...entry, selected: nextSelected }
      };
    });
  };

  const handleApplyCardModels = async (provider: ModelProvider) => {
    const entry = cardDiscoveredMap[provider.id];
    if (!entry || entry.selected.length === 0) {
      pushToast("请至少保留一个可用模型", "error");
      return;
    }
    setSavingCardId(provider.id);
    try {
      const ok = await upsertModel({
        id: provider.id,
        name: provider.name,
        apiType: provider.apiType,
        baseUrl: provider.baseUrl,
        models: entry.selected,
        isDefault: provider.isDefault
      });
      if (ok) {
        providerConfigEpochRef.current += 1;
        setTestResults({});
        setVisionTestResults({});
        setUtilityTestResults({});
        setUtilityVisionResults({});
        setCardDiscoveredMap((prev) => {
          const next = { ...prev };
          delete next[provider.id];
          return next;
        });
      }
    } finally {
      setSavingCardId(null);
    }
  };

  const handleSetProviderReasoningLevels = async (
    providerId: string,
    modelId: string,
    levels: readonly ExplicitReasoningLevel[]
  ) => {
    const key = buildModelKey(providerId, modelId);
    const normalized = normalizeExplicitReasoningLevels(levels);
    setSavingReasoningKeys((previous) => new Set(previous).add(key));
    try {
      await setModelReasoning(providerId, modelId, normalized);
    } finally {
      setSavingReasoningKeys((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  };

  const handleSelectDefaultHarness = async (harnessId: string) => {
    const normalized = normalizeDefaultHarnessId(harnessId);
    if (savingDefaultHarness || normalized === currentDefaultHarness) return;
    setSavingDefaultHarness(true);
    try {
      await saveAgentConfig({ defaultHarnessId: normalized });
    } finally {
      setSavingDefaultHarness(false);
    }
  };

  const handleToggleBackgroundSummary = async (enabled: boolean) => {
    if (savingBackgroundSummary || enabled === backgroundSummaryEnabled) return;
    setSavingBackgroundSummary(true);
    try {
      await saveAgentConfig({ backgroundSummaryEnabled: enabled });
    } finally {
      setSavingBackgroundSummary(false);
    }
  };

  if (settingsTab === "preferences") return (
    <>
      <div className="ext-card">
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>默认引擎</strong>
            <span className="source-tag builtin">
              当前使用 {resolvedDefaultHarnessLabel}
            </span>
          </div>
          <span className="source-tag">{savingDefaultHarness ? "保存中…" : "新对话生效"}</span>
        </div>
        <p className="preference-help">
          新对话和空白空间发起的任务使用此引擎。自动选择或指定引擎不可用时，优先使用已就绪的外部 Agent，否则使用内置引擎。
        </p>
        <label className="form-field" style={{ maxWidth: 420 }}>
          <span className="form-label">新会话使用</span>
          <Select
            className="form-input"
            value={currentDefaultHarness}
            disabled={savingDefaultHarness}
            onChange={(event) => void handleSelectDefaultHarness(event.target.value)}
          >
            <Select.Option value="">自动选择（优先外部 Agent）</Select.Option>
            {harnesses.map(item => {
              const ready = item.available && item.authenticated;
              return (
                <Select.Option key={item.id} value={item.id} disabled={!ready}>
                  {item.name}{ready ? "" : "（当前不可用）"}
                </Select.Option>
              );
            })}
          </Select>
        </label>
      </div>

      {/* 顶部：默认会话权限模式与分级安全护栏 */}
      <div className="ext-card security-guardrail-card">
        <div className="ext-top">
          <strong>新会话权限</strong>
          <span className="risk-pill ok" role="status">{savingDefaultPerm ? "正在保存权限…" : "命令与路径安全护栏已启用"}</span>
        </div>

        <p className="preference-help">
          出厂默认是「标准审批」。仅显式选择才会启用「完整访问」。已存在的会话保持各自当前权限，升级后原授权继续生效。所有模式均拒绝触及绝对红线的操作。
        </p>

        <div className="default-perm-options" role="group" aria-label="新会话默认权限">
          {DEFAULT_PERMISSION_MODE_OPTIONS.map((opt) => {
            const active = currentDefaultPermission === opt.id;
            const Icon = opt.id === "full" ? CircleAlert : opt.id === "workspace" ? Folder : ShieldCheck;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={savingDefaultPerm}
                aria-pressed={active}
                className={`default-perm-card ${active ? "active" : ""}`}
                onClick={() => void handleSelectDefaultPermission(opt.id)}
              >
                <div className="default-perm-head">
                  <span><Icon size={16} />{opt.label}</span>
                  {opt.id === "full" && <small>{opt.badge}</small>}
                  {active ? <CircleCheck size={16} /> : <Circle size={16} />}
                </div>
                <div className="default-perm-desc">{opt.description}</div>
              </button>
            );
          })}
        </div>

        <details className="security-guardrail-details">
          <summary>
            <span>
              <strong>查看全部安全护栏</strong>
              <small>
                强制拒绝 {HARD_DENY_GUARDRAILS.length} 条 · 标准/工作区二次确认 {FORCE_CONFIRM_GUARDRAILS.length} 条
              </small>
            </span>
          </summary>
          <div className="security-guardrail-grid">
            <div className="guardrail-box deny">
              <div className="guardrail-box-title"><ShieldX size={16} /> 绝对红线（全模式硬拒绝 40301）</div>
              <ul>
                {HARD_DENY_GUARDRAILS.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <div className="guardrail-box confirm">
              <div className="guardrail-box-title"><CircleAlert size={16} /> 次高危操作（标准/工作区强制二次确认，禁止本会话放行）</div>
              <ul>
                {FORCE_CONFIRM_GUARDRAILS.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </div>
        </details>
      </div>

      {/* 电脑操作：默认关闭的桌面能力，授权在对话中逐项确认；这里只做配置与管理 */}
      <ComputerUseCard />

      {/* 后台摘要预生成（实验，默认关闭） */}
      <div className="ext-card">
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>后台生成摘要（实验）</strong>
            <span className="source-tag builtin">
              {backgroundSummaryEnabled ? "已开启" : "默认关闭"}
            </span>
          </div>
          <span className="source-tag">{savingBackgroundSummary ? "保存中…" : "仅内置引擎"}</span>
        </div>
        <p className="preference-help">
          每轮结束后，内置引擎会在后台调用模型整理旧对话，供压缩上下文时复用。会话、历史游标或模型连接变化时摘要失效。生成失败或取消时仍按原方式压缩。外部 Agent 不受影响。
        </p>
        <label className="about-checkbox-row" style={{ marginTop: 10 }}>
          <input
            type="checkbox"
            checked={backgroundSummaryEnabled}
            disabled={savingBackgroundSummary}
            onChange={(event) => void handleToggleBackgroundSummary(event.target.checked)}
            style={{ accentColor: "var(--accent)" }}
          />
          <span>开启后台摘要预生成</span>
        </label>
      </div>

      <form className="ext-card" onSubmit={(event) => void handleSaveTrayLowMemory(event)}>
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>托盘低内存模式</strong>
            <span className="source-tag builtin">
              {savedTray.enabled ? `隐藏 ${Math.round(savedTray.delaySeconds / 60)} 分钟后释放` : "当前关闭"}
            </span>
          </div>
        </div>
        <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.55 }}>
          关闭窗口并隐藏到托盘一段时间后，先保存输入草稿、当前会话和聊天位置，再释放工作台界面。
          本地 Runtime、后台 Agent、消息队列和待审批任务继续运行，不会因为释放界面而停止。
        </div>
        {window.creaoneHost ? (
          <>
            <div className="form-grid">
              <label className="about-checkbox-row">
                <input
                  type="checkbox"
                  checked={trayDraft.enabled}
                  onChange={(event) => setTrayDraft((prev) => ({ ...prev, enabled: event.target.checked }))}
                  style={{ accentColor: "var(--accent)" }}
                />
                <span>启用托盘低内存模式</span>
              </label>
              <label className="form-field">
                <span className="form-label">隐藏后等待时间</span>
                <Select
                  className="form-input"
                  value={trayDraft.delaySeconds}
                  disabled={!trayDraft.enabled}
                  onChange={(event) => setTrayDraft((prev) => ({ ...prev, delaySeconds: Number(event.target.value) }))}
                >
                  <Select.Option value={60}>1 分钟</Select.Option>
                  <Select.Option value={300}>5 分钟</Select.Option>
                  <Select.Option value={900}>15 分钟</Select.Option>
                  <Select.Option value={1800}>30 分钟</Select.Option>
                </Select>
              </label>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <span style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-muted)" }}>
                从托盘重新打开时会恢复界面；后台运行和审批提醒不受影响。
              </span>
              <button type="submit" className="btn btn-accent" disabled={!trayDirty || savingTrayLowMemory}>
                {savingTrayLowMemory ? "保存中…" : "保存托盘设置"}
              </button>
            </div>
          </>
        ) : (
          <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>托盘低内存模式仅在桌面端可用。</div>
        )}
      </form>

      <div className="ext-card process-diagnostic-card">
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>进程内存诊断</strong>
            <span className="source-tag">按需采样</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={samplingProcesses || !window.creaoneHost?.diagnoseProcesses}
              onClick={() => void sampleProcessMemory()}
            >
              {samplingProcesses ? "采样中…" : "查看当前占用"}
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={samplingProcesses || !window.creaoneHost?.diagnoseProcesses}
              onClick={() => void handleCopyProcessDiagnostic()}
            >
              复制诊断
            </button>
          </div>
        </div>
        <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.55 }}>
          查看主进程、界面、GPU、Utility 与 Codex、Qoder、Java 等外部子进程的当前占用。
          只在点击时读取一次，不会定时轮询，也不会自动结束 Agent 进程。
          全部合计是各进程工作集直接相加，未扣除共享内存。
        </div>
        {processDiagnostic && (
          <>
            <div className="process-diagnostic-grid">
              {[
                ["主进程", processDiagnostic.groups.main.workingSetBytes],
                ["界面", processDiagnostic.groups.renderer.workingSetBytes],
                ["GPU", processDiagnostic.groups.gpu.workingSetBytes],
                ["Utility", processDiagnostic.groups.utility.workingSetBytes],
                ["Electron 合计", processDiagnostic.electron.workingSetBytes],
                ["外部子进程", processDiagnostic.groups.external.workingSetBytes],
                ["全部合计", processDiagnostic.total.workingSetBytes]
              ].map(([label, bytes]) => (
                <div className="process-diagnostic-metric" key={String(label)}>
                  <span>{label}</span>
                  <strong>{formatProcessMemory(Number(bytes))}</strong>
                </div>
              ))}
            </div>
            {processDiagnostic.externalByName.length > 0 && (
              <div className="process-diagnostic-external">
                {processDiagnostic.externalByName.map((item) => (
                  <span key={item.name}>
                    <code>{item.name}</code> {formatProcessMemory(item.workingSetBytes)} · {item.count} 个
                  </span>
                ))}
              </div>
            )}
            {processDiagnostic.warning && (
              <div className="magpie-offline-note">{processDiagnostic.warning}</div>
            )}
            <div className="process-diagnostic-time">
              采样时间：{new Date(processDiagnostic.sampledAt).toLocaleString("zh-CN", { hour12: false })}
            </div>
          </>
        )}
      </div>

      <DatabaseStorage />

      {/* 本机输入框草稿隐私与一键清理 */}
      <div className="ext-card">
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>输入框草稿</strong>
            <span className="source-tag">仅本机存储</span>
          </div>
          <button
            type="button"
            className="btn btn-danger"
            style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
            onClick={clearAllDrafts}
          >
            清空全部草稿
          </button>
        </div>
        <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.5 }}>
          本机最多保存 30 个会话的草稿文本和已就绪的附件信息。添加的文件会先交给本机运行时保存，清空草稿不会删除已上传的文件。
        </div>
      </div>
    </>
  );

  return (
    <>
      {/* 普通供应商标题与添加按钮 */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>
          API Key 在本机加密保存。本地网关可留空。
        </span>
        <button type="button" className="btn btn-accent" onClick={openNewModelForm}>
          + 添加模型供应商
        </button>
      </div>

      <div className="ext-card">
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>全局辅助模型</strong>
            <span className={`source-tag ${utilityModelState?.availability === "ready" ? "builtin" : ""}`}>
              {utilityModelState?.availability === "ready"
                ? "已就绪"
                : utilityModelState?.availability === "unconfigured"
                  ? "未配置"
                  : utilityModelState
                    ? "不可用 · 需重新选择"
                    : "读取中"}
            </span>
          </div>
          <span style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-muted)" }}>
            提示词润色 · 会话标题 · 上下文摘要
          </span>
        </div>

        {utilityModelState && utilityModelState.availability !== "ready" &&
          utilityModelState.availability !== "unconfigured" && (
          <div className="magpie-offline-note">{utilityModelState.detail}</div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 8 }}>
          <label className="form-field">
            <span className="form-label">供应商 / 连接</span>
            <Select
              className="form-select"
              value={utilitySupplierKey}
              onChange={(event) => {
                setUtilitySupplierKey(event.target.value);
                setUtilityModelId("");
              }}
              aria-label="全局辅助模型供应商"
            >
              <Select.Option value="">请选择</Select.Option>
              {utilitySupplierOptions.map((item) => (
                <Select.Option key={item.key} value={item.key}>
                  {item.label}{item.kind === "shared" ? "（共享连接）" : ""}
                </Select.Option>
              ))}
            </Select>
          </label>
          <label className="form-field">
            <span className="form-label">具体模型</span>
            <Select
              className="form-select"
              value={utilityModelId}
              onChange={(event) => {
                setUtilityModelId(event.target.value);
              }}
              disabled={!utilitySupplierKey}
              aria-label="全局辅助模型"
            >
              <Select.Option value="">请选择</Select.Option>
              {utilityModelOptions.map((candidate) => (
                <Select.Option key={candidate.target.modelId} value={candidate.target.modelId}>
                  {candidate.target.modelId}
                </Select.Option>
              ))}
            </Select>
          </label>
        </div>

        {selectedUtilityCandidate && (
          <div style={{ fontSize: "var(--ui-font-detail)", color: "var(--text-secondary)" }}>
            当前规格：{formatContextWindowTag(selectedUtilityCandidate.context.tokens)}
            {" · "}{formatContextWindowSourceLabel(selectedUtilityCandidate.context.source)}
          </div>
        )}

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={!selectedUtilityCandidate || testingUtility}
            onClick={() => void handleTestUtilityModel()}
          >
            {testingUtility ? "测试中…" : "测试连接"}
          </button>
          <button
            type="button"
            className="btn btn-subtle"
            disabled={!selectedUtilityCandidate || testingUtilityVision}
            onClick={() => void handleTestUtilityModelVision()}
            title="使用程序合成小图检测图片理解能力（不读取屏幕或本地文件），可能消耗少量 Token"
          >
            {testingUtilityVision ? "检测图片中…" : "测试图片能力"}
          </button>
          <button
            type="button"
            className="btn btn-accent"
            disabled={!selectedUtilityCandidate || savingUtility}
            onClick={() => void handleSaveUtilityModel()}
          >
            {savingUtility ? "保存中…" : "保存"}
          </button>
          {utilityModelState?.selection && (
            <button
              type="button"
              className="btn btn-subtle"
              disabled={savingUtility}
              onClick={() => void handleClearUtilityModel()}
            >
              取消配置
            </button>
          )}
          <span style={{ marginLeft: "auto", fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
            只使用这里选中的具体连接和模型，不跟随模型列表顺序或主模型切换。
          </span>
        </div>
        {utilityTestReport && <ModelCheckPanel report={utilityTestReport} />}
        {utilityVisionReport && <VisionCheckPanel report={utilityVisionReport} />}
      </div>

      {/* 上下文窗口解析优先级说明 */}
      <details className="ctx-priority-banner">
        <summary>如何确定上下文窗口大小？</summary>
        手动覆盖（总上下文窗口，覆盖接口输入限制） &gt; 当前连接接口上报（<code>/models</code>，含 Magpie 路由） &gt; 供应商默认
        &gt; 已核实的精确官方型号规格 &gt; 未知型号临时预算（128K）。理论最大窗口不会覆盖当前有效限制。
      </details>

      {modelFormOpen && (
        <form className="ext-card" onSubmit={handleSaveModel} style={{ borderColor: "var(--accent)" }}>
          <div className="ext-top">
            <strong>{editingModelId ? "编辑模型供应商" : "新增模型供应商"}</strong>
            <button type="button" className="icon-btn" onClick={() => setModelFormOpen(false)}>
              取消
            </button>
          </div>

          <div className="form-grid">
            {!editingModelId && (
              <div className="form-field">
                <span className="form-label">选择厂商预设（自动填充默认 API 地址与常用模型）</span>
                <div className="preset-grid">
                  {visibleProviderPresets.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`preset-chip ${selectedPresetId === preset.id ? "active" : ""}`}
                      onClick={() => applyModelPreset(preset)}
                    >
                      <span>{preset.label}</span>
                      <span className="preset-tag">{preset.tag}</span>
                    </button>
                  ))}
                </div>
                {presetHint && <div className="preset-hint">{presetHint}</div>}
              </div>
            )}

            <div style={{ display: "grid", gridTemplateColumns: "1fr 180px", gap: 8 }}>
              <label className="form-field">
                <span className="form-label">供应商显示名称</span>
                <input
                  className="form-input"
                  value={providerName}
                  onChange={(e) => setProviderName(e.target.value)}
                  placeholder={showMagpie
                    ? "例如：Magpie 本地路由 / 小米 MiMo / 智谱 AI"
                    : "例如：小米 MiMo / 智谱 AI"}
                  required
                />
              </label>
              <label className="form-field">
                <span className="form-label">协议类型</span>
                <Select
                  className="form-select"
                  value={apiType}
                  onChange={(e) => setApiType(e.target.value as ApiType)}
                >
                  <Select.Option value="openai-compatible">OpenAI Compatible</Select.Option>
                  <Select.Option value="openai">OpenAI 官方</Select.Option>
                  <Select.Option value="anthropic">Anthropic Claude</Select.Option>
                </Select>
              </label>
            </div>

            <label className="form-field">
              <span className="form-label">API Base URL</span>
              <input
                className="form-input"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                required
              />
            </label>

            <label className="form-field">
              <span className="form-label">
                API Key{" "}
                {editingModelId
                  ? "（留空则保留原加密密钥）"
                  : loopback
                    ? "（本机回环网关可留空，自动使用占位密钥）"
                    : "（必填，将加密存储）"}
              </span>
              <input
                type="password"
                className="form-input"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={loopback ? "可留空（本机网关无需真实 Key）" : "sk-..."}
              />
            </label>

            <div className="form-field">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <span className="form-label">可用模型 ID 列表（英文逗号分隔，或点击右侧实时拉取）</span>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "3px 9px", fontSize: "var(--ui-font-detail)" }}
                  disabled={discoveringForm}
                  onClick={() => void handleDiscoverInForm()}
                >
                  {discoveringForm ? "拉取中…" : "↻ 拉取最新模型列表"}
                </button>
              </div>
              <input
                className="form-input"
                value={modelsText}
                onChange={(e) => setModelsText(e.target.value)}
                placeholder="gpt-4o, claude-sonnet-4-5, deepseek-chat"
                required
              />

              {formDiscoveredModels && (
                <DiscoveredModelPicker
                  items={formDiscoveredModels}
                  selectedIds={currentFormModelIds}
                  onToggleId={toggleFormModelId}
                  onSelectAll={mergeFormModelIds}
                  onClearAll={() => setModelsText("")}
                  onClose={() => setFormDiscoveredModels(null)}
                />
              )}
            </div>

            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: "var(--ui-font-sm)" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={isDefaultModel}
                  onChange={(e) => setIsDefaultModel(e.target.checked)}
                />
                <span>设为默认主模型</span>
              </label>
            </div>
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="submit" className="btn btn-accent" disabled={savingModel}>
              {savingModel ? "加密保存中…" : "保存配置"}
            </button>
          </div>
        </form>
      )}

      {models.length === 0 ? (
        <div className="phase-placeholder">
          {showMagpie
            ? "添加模型供应商，或从下方的 Magpie 本地路由同步模型。"
            : "添加模型供应商后即可开始对话。"}
        </div>
      ) : (
        models.map((m) => {
          const testModelId = testModels[m.id] ?? m.models[0] ?? "";
          const testCheckKey = testModelId ? modelCheckKey(providerCheckTarget(m, testModelId)) : "";
          const testRes = testCheckKey ? testResults[testCheckKey] : undefined;
          const visionRes = testCheckKey ? visionTestResults[testCheckKey] : undefined;
          const discoveredEntry = cardDiscoveredMap[m.id];
          return (
            <div key={m.id} className="ext-card">
              <div className="ext-top">
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <strong>{m.name}</strong>
                  <span className="source-tag">{m.apiType}</span>
                  {m.isDefault && <span className="source-tag builtin">默认主模型</span>}
                  {utilityModelState?.selection?.providerId === m.id && (
                    <span className="source-tag team">
                      辅助模型：{utilityModelState.selection.modelId}
                    </span>
                  )}
                </div>
                <span className={`risk-pill ${m.hasApiKey ? "ok" : ""}`}>
                  {m.hasApiKey
                    ? `🔒 ${m.maskedKey || "safeStorage 已加密"}`
                    : isLoopbackBaseUrl(m.baseUrl)
                      ? "本机免密网关"
                      : "未设置 Key"}
                </span>
              </div>

              <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)" }}>
                接口地址：<code>{m.baseUrl}</code>
              </div>
              <div className="model-ctx-list">
                {m.models.map((modelId) => {
                  const key = buildModelKey(m.id, modelId);
                  const { resolution, offlineEstimated } = resolveProviderModelContext(m.id, modelId);
                  const visionBadge = formatVisionCapabilityBadge(modelContextWindows[key]?.vision);
                  const currentInputValue =
                    key in ctxOverrideDrafts
                      ? ctxOverrideDrafts[key]
                      : resolution.source === "user"
                        ? String(resolution.tokens)
                        : "";
                  const isDirty =
                    key in ctxOverrideDrafts &&
                    ctxOverrideDrafts[key].trim() !==
                      (resolution.source === "user" ? String(resolution.tokens) : "");
                  const isSaving = savingCtxKey === key;
                  const isEditing = editingCtxKey === key;
                  return (
                    <div key={modelId} className="model-ctx-row">
                      <div
                        className="model-ctx-info"
                        title={formatContextWindowTooltip(resolution, { offlineEstimated })}
                      >
                        <code style={{ fontSize: "var(--ui-font-sm)" }}>{modelId}</code>
                        <span className="model-ctx-tag">
                          {formatContextWindowTag(resolution.tokens)}
                        </span>
                        <span
                          className={`source-tag ${
                            resolution.source === "user"
                              ? "builtin"
                              : resolution.source === "discovered"
                                ? "local"
                                : resolution.source === "official"
                                  ? "team"
                                  : ""
                          }`}
                        >
                          {formatContextWindowSourceLabel(resolution.source)}
                          {offlineEstimated ? " · 离线估算" : ""}
                        </span>
                        <span
                          className={`vision-cap-tag is-${visionBadge.tone}`}
                          title={visionBadge.tooltip}
                        >
                          {visionBadge.label}
                        </span>
                        {resolution.conflict && (
                          <span className="model-ctx-conflict">
                            ⚠ 发现值 {formatContextWindowTag(resolution.conflict.tokens)} 与当前规格{" "}
                            {formatContextWindowTag(resolution.tokens)} 不一致
                          </span>
                        )}
                      </div>

                      <div className="model-ctx-editor">
                        {isEditing && (
                          <>
                            <input
                              type="text"
                              inputMode="numeric"
                              className="form-input model-ctx-input"
                              value={currentInputValue}
                              disabled={isSaving}
                              aria-label={`${modelId} 总上下文窗口覆盖 tokens`}
                              placeholder="总窗口 tokens"
                              onChange={(e) =>
                                setCtxOverrideDrafts((prev) => ({
                                  ...prev,
                                  [key]: e.target.value
                                }))
                              }
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void handleSaveContextOverride(m.id, modelId);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="btn btn-subtle"
                              style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                              disabled={isSaving || !isDirty}
                              onClick={() => void handleSaveContextOverride(m.id, modelId)}
                            >
                              {isSaving ? "保存中…" : "保存"}
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="btn btn-subtle"
                          style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                          disabled={isSaving}
                          onClick={() => setEditingCtxKey(isEditing ? null : key)}
                        >
                          {isEditing ? "收起" : "手动覆盖"}
                        </button>
                        {resolution.source === "user" && (
                          <button
                            type="button"
                            className="btn btn-subtle"
                            style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                            disabled={isSaving}
                            onClick={() => void handleResetContextOverride(m.id, modelId)}
                          >
                            恢复自动
                          </button>
                        )}
                      </div>

                      {m.apiType === "openai-compatible" && (
                        <div
                          style={{
                            flexBasis: "100%",
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            flexWrap: "wrap",
                            paddingTop: 2,
                            fontSize: "var(--ui-font-xs)",
                            color: "var(--text-muted)"
                          }}
                        >
                          <span>推理能力（reasoning_effort）</span>
                          {EXPLICIT_REASONING_LEVELS.map((level) => {
                            const configured = normalizeExplicitReasoningLevels(
                              m.reasoningModels?.[modelId]?.levels
                            );
                            const active = configured.includes(level);
                            const saving = savingReasoningKeys.has(key);
                            return (
                              <button
                                key={level}
                                type="button"
                                className="btn btn-subtle"
                                aria-pressed={active}
                                disabled={saving}
                                style={{
                                  padding: "2px 7px",
                                  fontSize: "var(--ui-font-caption)",
                                  ...(active
                                    ? {
                                        borderColor: "var(--accent)",
                                        color: "var(--accent)",
                                        background: "color-mix(in srgb, var(--accent) 12%, transparent)"
                                      }
                                    : {})
                                }}
                                onClick={() => void handleSetProviderReasoningLevels(
                                  m.id,
                                  modelId,
                                  active ? configured.filter((item) => item !== level) : [...configured, level]
                                )}
                              >
                                {REASONING_LABELS[level]}
                              </button>
                            );
                          })}
                          {normalizeExplicitReasoningLevels(m.reasoningModels?.[modelId]?.levels).length === 0 && (
                            <span>未启用（不发送参数）</span>
                          )}
                          {normalizeExplicitReasoningLevels(m.reasoningModels?.[modelId]?.levels).length > 0 && (
                            <button
                              type="button"
                              className="btn btn-subtle"
                              disabled={savingReasoningKeys.has(key)}
                              style={{ padding: "2px 7px", fontSize: "var(--ui-font-caption)" }}
                              onClick={() => void handleSetProviderReasoningLevels(m.id, modelId, [])}
                            >
                              清除
                            </button>
                          )}
                          <span style={{ flexBasis: "100%" }}>
                            仅在确认上游支持后开启；未声明的档位仍会保持“自动”，不会发送推理参数。
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {testRes && <ModelCheckPanel report={testRes} />}
              {visionRes && <VisionCheckPanel report={visionRes} />}

              {discoveredEntry && (
                <DiscoveredModelPicker
                  items={discoveredEntry.items}
                  selectedIds={discoveredEntry.selected}
                  onToggleId={(id) => handleToggleCardModel(m.id, id)}
                  onSelectAll={(ids) =>
                    setCardDiscoveredMap((prev) => ({
                      ...prev,
                      [m.id]: {
                        ...prev[m.id],
                        selected: Array.from(new Set([...prev[m.id].selected, ...ids]))
                      }
                    }))
                  }
                  onClearAll={() =>
                    setCardDiscoveredMap((prev) => ({
                      ...prev,
                      [m.id]: { ...prev[m.id], selected: [] }
                    }))
                  }
                  onClose={() =>
                    setCardDiscoveredMap((prev) => {
                      const next = { ...prev };
                      delete next[m.id];
                      return next;
                    })
                  }
                  footerActions={
                    <button
                      type="button"
                      className="btn btn-accent"
                      style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                      disabled={savingCardId === m.id || discoveredEntry.selected.length === 0}
                      onClick={() => void handleApplyCardModels(m)}
                    >
                      {savingCardId === m.id ? "保存中…" : "应用模型更改"}
                    </button>
                  }
                />
              )}

              <div style={{ display: "flex", gap: 8, marginTop: 2, flexWrap: "wrap", alignItems: "center" }}>
                {m.models.length > 0 && (
                  <Select
                    className="model-test-select"
                    aria-label={`${m.name} 待测试模型`}
                    value={testModelId}
                    onChange={(event) => setTestModels((prev) => ({ ...prev, [m.id]: event.target.value }))}
                  >
                    {m.models.map((modelId) => (
                      <Select.Option key={modelId} value={modelId}>{modelId}</Select.Option>
                    ))}
                  </Select>
                )}
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                  disabled={testingKey !== null || !testModelId}
                  onClick={() => void handleTestProvider(m, testModelId)}
                  title="点击后才会向该模型发送最多三次极短的真实请求（可能产生少量 API 费用）；工具只验证名称与参数，不执行任何动作"
                >
                  {testingKey !== null ? "测试中…" : "测试模型"}
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                  disabled={testingVisionKey !== null || !testModelId}
                  onClick={() => void handleTestProviderVision(m, testModelId)}
                  title="使用程序合成小图检测图片理解能力（不读取屏幕、本地文件或会话内容）；可能消耗少量 Token"
                >
                  {testingVisionKey === testCheckKey ? "检测图片中…" : "测试图片能力"}
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                  disabled={refreshingProviderId === m.id}
                  onClick={() => void handleRefreshProviderModels(m)}
                >
                  {refreshingProviderId === m.id ? "拉取中…" : "↻ 刷新模型"}
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                  onClick={() => openEditModelForm(m)}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)", marginLeft: "auto" }}
                  onClick={() => {
                    providerConfigEpochRef.current += 1;
                    setTestResults({});
                    setVisionTestResults({});
                    setUtilityTestResults({});
                    setUtilityVisionResults({});
                    void deleteModel(m.id);
                  }}
                >
                  删除
                </button>
              </div>
              <div className="model-check-hint">
                「测试模型」和「测试图片能力」仅在点击后发送极短真实请求，可能产生少量 API 费用（Token）；不会自动运行。图片能力检测使用程序合成小图，不读取屏幕、本地文件或会话内容。
              </div>
            </div>
          );
        })
      )}

      {/* 未安装、未显式配置且没有已保存供应商时，不展示任何 Magpie 入口。 */}
      {showMagpie && <div className="ext-card magpie-card">
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <strong>Magpie 本地路由</strong>
            <span
              className={`risk-pill ${
                magpieRefreshing ? "" : magpieStatus?.online ? "ok" : "no"
              }`}
            >
              {probingMagpie
                ? "探测中…"
                : magpieStatus?.refreshing
                  ? magpieStatus.online
                    ? "◐ 上次在线 · 正在复检"
                    : magpieStatus.installed
                      ? "◐ 已安装 · 正在复检网关"
                      : "◐ 上次未在线 · 正在复检"
                  : magpieStatus?.online
                    ? `● 在线 · ${magpieRoutingGroupsCount} 路由组 / ${magpieStatus.models.length} 模型`
                    : magpieStatus?.installed
                      ? "● 已安装 · 网关未在线"
                      : magpieStatus?.configured
                        ? "○ 已配置 · 网关未在线"
                        : "○ 未在线"}
            </span>
            {currentMagpieProvider && (
              <span className="source-tag builtin">
                已同步 {currentMagpieProvider.models.length} 个模型
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="btn btn-subtle"
              style={{ padding: "4px 9px", fontSize: "var(--ui-font-detail)" }}
              disabled={magpieRefreshing}
              onClick={() => void handleProbeMagpie()}
            >
              {magpieRefreshing ? "复检中…" : "↻ 探测"}
            </button>
            <button
              type="button"
              className="btn btn-accent"
              style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
              onClick={() => void handleToggleMagpieManager()}
            >
              {magpieManageOpen ? "收起同步面板" : "管理 / 同步 Magpie 模型"}
            </button>
          </div>
        </div>

        <div className="magpie-meta-row">
          <span>
            路由地址：<code>{magpieStatus?.baseUrl || "http://127.0.0.1:3425/v1"}</code>
          </span>
          <span>
            本地控制台：<code>{magpieStatus?.dashboardUrl || "http://127.0.0.1:3425"}</code>
          </span>
          {magpieCheckedAtLabel && (
            <span>
              上次探测：<code>{magpieCheckedAtLabel}</code>
            </span>
          )}
          <button
            type="button"
            className="btn btn-subtle"
            style={{ padding: "1px 7px", fontSize: "var(--ui-font-xs)" }}
            onClick={() => void handleCopyMagpieDashboard()}
          >
            复制控制台地址
          </button>
        </div>

        {magpieStatus?.stale && magpieStatus.refreshing && (
          <div className="magpie-offline-note">
            当前显示上次探测{magpieCheckedAtLabel ? `（${magpieCheckedAtLabel}）` : ""}的结果，正在后台复检，完成后会自动更新。
          </div>
        )}

        {!magpieRefreshing && magpieStatus && !magpieStatus.online && (
          <div className="magpie-offline-note">
            {magpieStatus.installed
              ? `已检测到本机 Magpie，但网关当前未运行：${magpieStatus.error || "连接被拒绝"}。请启动 Magpie 后点击「↻ 探测」。`
              : magpieStatus.configured
                ? `已配置 Magpie 地址，但网关当前不可用：${magpieStatus.error || "连接被拒绝"}。请确认服务已启动后重试。`
                : `未检测到 Magpie 网关运行：${magpieStatus.error || "连接被拒绝"}。请启动 Magpie 后点击「↻ 探测」。`}
          </div>
        )}

        {magpieManageOpen && (
          <div className="discover-panel" style={{ marginTop: 4 }}>
            <div className="discover-head">
              <input
                type="text"
                className="form-input discover-search"
                value={magpieSearch}
                onChange={(e) => setMagpieSearch(e.target.value)}
                placeholder="筛选 Magpie 路由组 (group/*, auto/*) 或渠道模型…"
              />
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                  onClick={() => {
                    const groups = (magpieStatus?.models ?? [])
                      .filter((m) => m.isRoutingGroup)
                      .map((m) => m.id);
                    setSelectedMagpieIds(groups);
                  }}
                >
                  仅选路由组 ({magpieRoutingGroupsCount})
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                  onClick={() =>
                    setSelectedMagpieIds(filteredMagpieModels.map((m) => m.id))
                  }
                >
                  全选当前
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                  onClick={() => setSelectedMagpieIds([])}
                >
                  清空
                </button>
              </div>
            </div>

            {(magpieStatus?.models ?? []).length === 0 ? (
              <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)", padding: "6px 2px" }}>
                当前未从 Magpie 获取到可用模型，请确认 Magpie 网关已在线并至少启用了 1 个模型或路由组。
              </div>
            ) : (
              <div className="magpie-model-list">
                {filteredMagpieModels.map((item) => {
                  const checked = selectedMagpieIds.includes(item.id);
                  return (
                    <label
                      key={item.id}
                      className={`magpie-model-row ${checked ? "selected" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => handleToggleMagpieModel(item.id)}
                      />
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
                        {(item.isRoutingGroup || item.routingKind === "group" || item.routingKind === "auto") && (
                          <span className="routing-badge">
                            {item.routingKind === "auto" || item.id.startsWith("auto/") ? "自动路由" : "路由组"}
                          </span>
                        )}
                        <strong style={{ fontSize: "var(--ui-font-sm)" }}>{item.displayName || item.id}</strong>
                        {item.displayName !== item.id && (
                          <code style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>{item.id}</code>
                        )}
                      </div>
                      <span className="magpie-model-owner">
                        {item.label || item.ownedBy}
                        {typeof item.contextWindow === "number" && (
                          <> · 接口上报 {formatContextWindowTag(item.contextWindow)}</>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="magpie-sync-footer">
              <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: "var(--ui-font-sm)" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={magpieIsDefault}
                    onChange={(e) => setMagpieIsDefault(e.target.checked)}
                  />
                  <span>设为默认主模型</span>
                </label>
              </div>
              <button
                type="button"
                className="btn btn-accent"
                disabled={syncingMagpie || selectedMagpieIds.length === 0}
                onClick={() => void handleSyncMagpie()}
              >
                {syncingMagpie
                  ? "同步中…"
                  : `一键同步到 CreaOne (${selectedMagpieIds.length})`}
              </button>
            </div>
          </div>
        )}
      </div>}

    </>
  );
};
