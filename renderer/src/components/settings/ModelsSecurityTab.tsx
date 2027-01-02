/**
 * 设置中心 Tab 2：模型供应商配置、拉取最新模型列表、Magpie 本地路由管理与钥匙串安全
 */

import { Circle, CircleAlert, CircleCheck, Folder, MoreHorizontal, Pencil, Search, ShieldCheck, ShieldX, X } from "lucide-react";
import { ModelBrandIcon, ProviderBrandIcon } from "../icons/ModelBrandIcon";
import { resolveModelBrand, resolveProviderBrand } from "../icons/brandResolve";
import { Select } from "../ui/Select";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ApiType,
  BillingMode,
  DefaultPermissionMode,
  DesktopConfig,
  DiscoveredModelItem,
  ExplicitReasoningLevel,
  ModelCheckReport,
  ModelProvider,
  ModelsDevCatalogStatus,
  ModelSyncPreviewResult,
  ProcessMemoryDiagnostic,
  UnifiedModelSpecItem,
  UtilityModelCandidate,
  UtilityModelState,
  VisionCheckReport
} from "../../types/contract";
import { apiClient } from "../../api/client";
import {
  formatBillingModeLabel,
  formatExchangeRateSourceLabel,
  formatModelPriceTag,
  formatPricingSourceLabel,
} from "../../utils/costFormat";
import { useCostDisplay } from "../../hooks/useCostDisplay";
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
import { MODEL_PROVIDER_PRESETS, type ModelProviderPreset, type ProviderPresetCategory } from "../../data/modelPresets";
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
import { useUnsavedChangesGuard } from "../../hooks/useUnsavedChangesGuard";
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
    reloadModels,
    magpieStatus,
    refreshMagpieStatus,
    syncMagpieModels,
    harnesses,
    agentConfig,
    saveAgentConfig,
    desktopConfig,
    savingTrayLowMemory,
    saveTrayLowMemory,
    costDisplayConfig,
    exchangeRateStatus,
    savingCostDisplay,
    saveCostDisplayConfig,
    refreshExchangeRates,
    pushToast
  } = useWorkbench();
  const costDisplay = useCostDisplay();
  const [manualRateDraft, setManualRateDraft] = useState("");

  // 模型上下文窗口覆盖输入草稿与保存态（key = providerId::modelId）
  const [ctxOverrideDrafts, setCtxOverrideDrafts] = useState<Record<string, string>>({});
  const [savingCtxKey, setSavingCtxKey] = useState<string | null>(null);
  const [editingCtxKey, setEditingCtxKey] = useState<string | null>(null);
  // 统一模型规格 V2 状态（规格库、单模型完整能力与价格、同步差异弹窗）
  const [specsByKey, setSpecsByKey] = useState<Record<string, UnifiedModelSpecItem>>({});
  const [catalogStatus, setCatalogStatus] = useState<ModelsDevCatalogStatus | null>(null);
  const [checkingSpecs, setCheckingSpecs] = useState(false);
  const [syncPreview, setSyncPreview] = useState<ModelSyncPreviewResult | null>(null);
  const [syncAddIds, setSyncAddIds] = useState<string[]>([]);
  const [syncRestoreIds, setSyncRestoreIds] = useState<string[]>([]);
  const [syncRemoveIds, setSyncRemoveIds] = useState<string[]>([]);
  const [applyingSync, setApplyingSync] = useState(false);
  const syncDialogRef = useRef<HTMLDialogElement>(null);
  const [specDrafts, setSpecDrafts] = useState<Record<string, { maxInput: string; maxOutput: string; customName: string }>>({});
  const [pricingDrafts, setPricingDrafts] = useState<Record<string, {
    currency: string;
    billingMode: BillingMode;
    inputPerMillion: string;
    outputPerMillion: string;
    cacheReadPerMillion: string;
    cacheWritePerMillion: string;
    note: string;
  }>>({});
  const [savingSpecKey, setSavingSpecKey] = useState<string | null>(null);
  const [utilityExpanded, setUtilityExpanded] = useState(false);
  const [providerSearch, setProviderSearch] = useState("");
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [presetCategory, setPresetCategory] = useState<ProviderPresetCategory | "all">("all");
  const [presetSearch, setPresetSearch] = useState("");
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
  useUnsavedChangesGuard(
    Boolean(manualRateDraft.trim()) || Object.keys(ctxOverrideDrafts).length > 0 ||
      Object.keys(specDrafts).length > 0 || Object.keys(pricingDrafts).length > 0,
    "模型规格、价格或汇率草稿",
    "settings",
  );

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
  const modelFormBaselineRef = useRef({
    providerName: "", apiType: "openai-compatible" as ApiType, baseUrl: "", apiKey: "", modelsText: "", isDefaultModel: false,
  });
  const modelFormDirty = modelFormOpen && (
    providerName !== modelFormBaselineRef.current.providerName ||
    apiType !== modelFormBaselineRef.current.apiType ||
    baseUrl !== modelFormBaselineRef.current.baseUrl ||
    apiKey !== modelFormBaselineRef.current.apiKey ||
    modelsText !== modelFormBaselineRef.current.modelsText ||
    isDefaultModel !== modelFormBaselineRef.current.isDefaultModel
  );
  const confirmModelFormLeave = useUnsavedChangesGuard(modelFormDirty, "模型供应商配置", "settings");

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

  const filteredProviderPresets = useMemo(() => {
    const q = presetSearch.trim().toLowerCase();
    return visibleProviderPresets.filter((preset) => {
      const catOk = presetCategory === "all" || preset.category === presetCategory;
      const qOk =
        !q ||
        preset.label.toLowerCase().includes(q) ||
        preset.name.toLowerCase().includes(q) ||
        preset.baseUrl.toLowerCase().includes(q) ||
        preset.models.some((id) => id.toLowerCase().includes(q));
      return catOk && qOk;
    });
  }, [visibleProviderPresets, presetCategory, presetSearch]);

  const filteredProviders = useMemo(() => {
    const q = providerSearch.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.baseUrl.toLowerCase().includes(q) ||
        item.models.some((mid) => mid.toLowerCase().includes(q))
    );
  }, [models, providerSearch]);

  const activeProvider = useMemo(
    () => filteredProviders.find((item) => item.id === selectedProviderId) ?? filteredProviders[0] ?? null,
    [filteredProviders, selectedProviderId]
  );

  useEffect(() => {
    setMoreMenuOpen(false);
  }, [activeProvider?.id]);

  const handleSetDefaultProvider = async (provider: ModelProvider) => {
    if (provider.isDefault) return;
    const ok = await upsertModel({
      id: provider.id,
      name: provider.name,
      apiType: provider.apiType,
      baseUrl: provider.baseUrl,
      models: provider.models,
      isDefault: true
    });
    if (ok) {
      pushToast(`已将「${provider.name}」设为默认主模型连接`);
    }
  };

  const handleDeleteProviderWithConfirm = async (provider: ModelProvider) => {
    const isUtilityRef = utilityModelState?.selection?.providerId === provider.id;
    const confirmed = await confirmAction({
      title: `删除供应商「${provider.name}」？`,
      description: isUtilityRef
        ? "删除后无法恢复，且全局辅助模型当前正引用此供应商，删除后需重新选择全局辅助模型。"
        : provider.isDefault
          ? "删除后无法恢复，且当前默认主模型连接将失效。"
          : "删除后将移除该供应商连接与已保存的加密密钥，且无法恢复。",
      detail: `接口地址：${provider.baseUrl}`,
      confirmLabel: "确认删除",
      tone: "danger"
    });
    if (!confirmed) return;
    providerConfigEpochRef.current += 1;
    setTestResults({});
    setVisionTestResults({});
    setUtilityTestResults({});
    setUtilityVisionResults({});
    await deleteModel(provider.id);
    if (selectedProviderId === provider.id) {
      setSelectedProviderId(null);
    }
  };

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
    const nextDefaultModel = models.length === 0;
    modelFormBaselineRef.current = {
      providerName: defaultPreset.name, apiType: defaultPreset.apiType, baseUrl: defaultPreset.baseUrl,
      apiKey: "", modelsText: defaultPreset.models.join(", "), isDefaultModel: nextDefaultModel,
    };
    applyModelPreset(defaultPreset);
    setApiKey("");
    setIsDefaultModel(nextDefaultModel);
    setFormDiscoveredModels(null);
    setModelFormOpen(true);
  };

  const openEditModelForm = (provider: ModelProvider) => {
    modelFormBaselineRef.current = {
      providerName: provider.name, apiType: provider.apiType, baseUrl: provider.baseUrl,
      apiKey: "", modelsText: provider.models.join(", "), isDefaultModel: provider.isDefault,
    };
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
  const requestCloseModelForm = async () => {
    if (await confirmModelFormLeave()) setModelFormOpen(false);
  };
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

  const loadUnifiedSpecs = async () => {
    try {
      const res = await apiClient.listModelSpecs();
      setCatalogStatus(res.catalogStatus);
      const next: Record<string, UnifiedModelSpecItem> = {};
      for (const item of res.items) {
        next[buildModelKey(item.identity.providerId, item.identity.modelId)] = item;
      }
      setSpecsByKey(next);
    } catch {
      // 规格库不可用时保持现有回落展示，不阻塞设置页
    }
  };

  useEffect(() => {
    void loadUnifiedSpecs();
  }, [models.length]);

  useEffect(() => {
    if (syncPreview) syncDialogRef.current?.showModal();
  }, [syncPreview]);

  const handleCheckSpecs = async () => {
    if (checkingSpecs) return;
    setCheckingSpecs(true);
    try {
      const status = await apiClient.refreshModelsDevCatalog();
      setCatalogStatus(status);
      await loadUnifiedSpecs();
      void refreshModelContextWindows();
      pushToast(
        status.lastError
          ? `规格库刷新失败，已保留上次有效缓存：${status.lastError}`
          : `规格库已更新（${status.providerCount} 厂商 / ${status.modelCount} 模型）`,
        status.lastError ? "error" : undefined,
      );
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "检查规格失败", "error");
    } finally {
      setCheckingSpecs(false);
    }
  };

  const handleRefreshProviderModels = async (provider: ModelProvider) => {
    setRefreshingProviderId(provider.id);
    try {
      const preview = await apiClient.previewModelSync(provider.id);
      setCatalogStatus(preview.catalogStatus);
      setSyncPreview(preview);
      setSyncAddIds(preview.added.map((item) => item.id));
      setSyncRestoreIds([]);
      setSyncRemoveIds([]);
    } catch (error) {
      // 只读发现失败绝不覆盖或删除任何有效配置，回落提示错误
      pushToast(error instanceof Error ? error.message : "刷新模型失败，现有配置保持不变", "error");
    } finally {
      setRefreshingProviderId(null);
    }
  };

  const handleApplySync = async () => {
    if (!syncPreview || applyingSync) return;
    setApplyingSync(true);
    try {
      const markUnavailableIds = syncPreview.unavailable
        .map((u) => u.modelId)
        .filter((id) => !syncRemoveIds.includes(id));
      const res = await apiClient.applyModelSync(syncPreview.providerId, {
        addModelIds: syncAddIds,
        restoreHiddenIds: syncRestoreIds,
        markUnavailableIds,
        removeModelIds: syncRemoveIds,
        applySpecUpdates: true,
        expectedEpoch: syncPreview.epoch,
        discoveredModels: syncPreview.discoveredModels.map((item) => ({
          id: item.id,
          displayName: item.displayName,
          metadata: item.metadata as Record<string, unknown> | undefined,
        })),
      });
      setSpecsByKey((prev) => {
        const next = { ...prev };
        for (const item of res.items) {
          next[buildModelKey(item.identity.providerId, item.identity.modelId)] = item;
        }
        return next;
      });
      setSyncPreview(null);
      await Promise.all([reloadModels?.(), loadUnifiedSpecs(), refreshModelContextWindows()]);
      if (res.blockedRemovals.length > 0) {
        const names = res.blockedRemovals.map((b) => b.modelId).join("、");
        pushToast(`同步完成：${names} 仍被引用，已拒绝删除并保留为暂不可用`, "error");
      } else {
        pushToast("模型同步已事务应用");
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "应用同步失败", "error");
    } finally {
      setApplyingSync(false);
    }
  };

  const handleSaveExtendedSpec = async (providerId: string, modelId: string) => {
    const key = buildModelKey(providerId, modelId);
    const draft = specDrafts[key];
    if (!draft) return;
    const parseOpt = (raw: string): number | null | undefined => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num) || num <= 0) return undefined;
      return num;
    };
    const maxInputTokens = parseOpt(draft.maxInput);
    const maxOutputTokens = parseOpt(draft.maxOutput);
    if (draft.maxInput.trim() && maxInputTokens === undefined) {
      pushToast("最大输入必须是正整数", "error");
      return;
    }
    if (draft.maxOutput.trim() && maxOutputTokens === undefined) {
      pushToast("最大输出必须是正整数", "error");
      return;
    }
    setSavingSpecKey(key);
    try {
      const updated = await apiClient.updateModelSpec(providerId, {
        modelId,
        maxInputTokens,
        maxOutputTokens,
        customName: draft.customName.trim() || null,
      });
      setSpecsByKey((prev) => ({ ...prev, [key]: updated }));
      void refreshModelContextWindows();
      pushToast("规格已保存并锁定");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存规格失败", "error");
    } finally {
      setSavingSpecKey(null);
    }
  };

  const handleSetManualVision = async (providerId: string, modelId: string, value: boolean | null) => {
    const key = buildModelKey(providerId, modelId);
    setSavingSpecKey(key);
    try {
      const updated = await apiClient.updateModelSpec(providerId, { modelId, supportsVision: value });
      setSpecsByKey((prev) => ({ ...prev, [key]: updated }));
      void refreshModelContextWindows();
      pushToast(value === null ? "已恢复自动识别视觉能力" : value ? "已手动声明支持图片输入（非实测）" : "已手动声明仅支持文本输入");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新视觉声明失败", "error");
    } finally {
      setSavingSpecKey(null);
    }
  };

  const handleToggleModelHidden = async (providerId: string, modelId: string, hidden: boolean) => {
    const key = buildModelKey(providerId, modelId);
    setSavingSpecKey(key);
    try {
      const updated = await apiClient.updateModelSpec(providerId, { modelId, hidden });
      setSpecsByKey((prev) => ({ ...prev, [key]: updated }));
      pushToast(hidden ? "已隐藏该模型（刷新不自动恢复）" : "已恢复显示该模型");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新隐藏状态失败", "error");
    } finally {
      setSavingSpecKey(null);
    }
  };

  const handleSaveModelPricing = async (providerId: string, modelId: string) => {
    const key = buildModelKey(providerId, modelId);
    const draft = pricingDrafts[key];
    if (!draft) return;
    const parseRate = (raw: string): number | null | undefined => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num < 0) return undefined;
      return num;
    };
    const inputPerMillion = parseRate(draft.inputPerMillion);
    const outputPerMillion = parseRate(draft.outputPerMillion);
    const cacheReadPerMillion = parseRate(draft.cacheReadPerMillion);
    const cacheWritePerMillion = parseRate(draft.cacheWritePerMillion);
    if (
      (draft.inputPerMillion.trim() && inputPerMillion === undefined) ||
      (draft.outputPerMillion.trim() && outputPerMillion === undefined) ||
      (draft.cacheReadPerMillion.trim() && cacheReadPerMillion === undefined) ||
      (draft.cacheWritePerMillion.trim() && cacheWritePerMillion === undefined)
    ) {
      pushToast("单价必须是非负数字（每百万 Token）", "error");
      return;
    }
    setSavingSpecKey(key);
    try {
      const updated = await apiClient.updateModelPricing(providerId, {
        modelId,
        currency: draft.currency.trim() || "USD",
        billingMode: draft.billingMode,
        inputPerMillion,
        outputPerMillion,
        cacheReadPerMillion,
        cacheWritePerMillion,
        locked: true,
        note: draft.note.trim() || undefined,
      });
      setSpecsByKey((prev) => ({ ...prev, [key]: updated }));
      pushToast("价格已保存并锁定");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "保存价格失败", "error");
    } finally {
      setSavingSpecKey(null);
    }
  };

  const handleResetModelPricing = async (providerId: string, modelId: string) => {
    const key = buildModelKey(providerId, modelId);
    setSavingSpecKey(key);
    try {
      const updated = await apiClient.updateModelPricing(providerId, { modelId, reset: true });
      setSpecsByKey((prev) => ({ ...prev, [key]: updated }));
      setPricingDrafts((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      pushToast("已恢复自动识别价格");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "恢复价格失败", "error");
    } finally {
      setSavingSpecKey(null);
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
      <section className="sg-section">
        <div className="sg-title">引擎与会话</div>
        <div className="sg-row" data-setting-id="default-engine">
          <div className="sg-info">
            <div className="sg-label">
              <span>默认引擎</span>
              <span className="source-tag builtin">当前使用 {resolvedDefaultHarnessLabel}</span>
            </div>
            <div className="sg-desc">
              新对话和空白空间发起的任务使用此引擎。自动选择或指定引擎不可用时，优先使用已就绪的外部 Agent，否则使用内置引擎。
            </div>
          </div>
          <div className="sg-ctrl" style={{ minWidth: 220 }}>
            <Select
              className="form-input"
              aria-label="新会话默认引擎"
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
          </div>
        </div>
      </section>

      <section className="sg-section">
        <div className="sg-title">安全与权限</div>
        <div className="sg-row is-column" data-setting-id="approval-policy">
          <div className="sg-row-top">
            <div className="sg-info">
              <div className="sg-label">
                <span>新会话权限</span>
                <span className="risk-pill ok" role="status">
                  {savingDefaultPerm ? "正在保存权限…" : "命令与路径安全护栏已启用"}
                </span>
              </div>
              <div className="sg-desc">
                出厂默认「标准审批」。仅显式选择才会启用「完整访问」。已存在会话保持各自当前授权，所有模式均拒绝绝对红线操作。
              </div>
            </div>
          </div>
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

        <div style={{ paddingTop: 12 }}>
          <ComputerUseCard />
        </div>
      </section>

      <section className="sg-section">
        <div className="sg-title">桌面与效率</div>
        <div className="sg-row">
          <div className="sg-info">
            <div className="sg-label">
              <span>后台生成摘要（实验）</span>
              <span className="source-tag builtin">{backgroundSummaryEnabled ? "已开启" : "默认关闭"}</span>
              <span className="source-tag">仅内置引擎</span>
            </div>
            <div className="sg-desc">
              每轮结束后在后台整理旧对话以复用压缩摘要；会话或模型变化时自动失效，外部 Agent 不受影响。
            </div>
          </div>
          <div className="sg-ctrl">
            <label className="about-checkbox-row" style={{ margin: 0 }}>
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
        </div>
        <form className="sg-row is-column" data-setting-id="tray-low-memory" onSubmit={(event) => void handleSaveTrayLowMemory(event)}>
          <div className="sg-row-top">
            <div className="sg-info">
              <div className="sg-label">
                <span>托盘低内存模式</span>
                <span className="source-tag builtin">
                  {savedTray.enabled ? `隐藏 ${Math.round(savedTray.delaySeconds / 60)} 分钟后释放` : "当前关闭"}
                </span>
              </div>
              <div className="sg-desc">
                关闭窗口并隐藏到托盘一段时间后释放工作台界面；本地 Runtime、后台 Agent 与待审批任务继续运行。
              </div>
            </div>
            {!window.creaoneHost && (
              <span style={{ fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>仅桌面端可用</span>
            )}
          </div>
          {window.creaoneHost && (
            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <label className="about-checkbox-row" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  checked={trayDraft.enabled}
                  onChange={(event) => setTrayDraft((prev) => ({ ...prev, enabled: event.target.checked }))}
                  style={{ accentColor: "var(--accent)" }}
                />
                <span>启用托盘低内存模式</span>
              </label>
              <Select
                className="form-input"
                aria-label="隐藏后等待时间"
                value={trayDraft.delaySeconds}
                disabled={!trayDraft.enabled}
                onChange={(event) => setTrayDraft((prev) => ({ ...prev, delaySeconds: Number(event.target.value) }))}
              >
                <Select.Option value={60}>1 分钟</Select.Option>
                <Select.Option value={300}>5 分钟</Select.Option>
                <Select.Option value={900}>15 分钟</Select.Option>
                <Select.Option value={1800}>30 分钟</Select.Option>
              </Select>
              <button type="submit" className="btn btn-accent" disabled={!trayDirty || savingTrayLowMemory}>
                {savingTrayLowMemory ? "保存中…" : "保存托盘设置"}
              </button>
            </div>
          )}
        </form>
      </section>

      <details className="preferences-advanced">
        <summary>高级设置 · 存储与诊断</summary>
        <section className="sg-section">
        <div className="sg-title">运行诊断</div>
        <div className="sg-row is-column">
          <div className="sg-row-top">
            <div className="sg-info">
              <div className="sg-label">
                <span>进程内存诊断</span>
                <span className="source-tag">按需采样</span>
              </div>
              <div className="sg-desc">
                只在点击时读取主进程、界面、GPU、Utility 与外部子进程占用一次，不定时轮询，也不会自动结束进程。
              </div>
            </div>
            <div className="sg-ctrl">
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

        <div style={{ paddingTop: 12 }} data-setting-id="database-storage">
          <DatabaseStorage />
        </div>

        <div className="sg-title">数据清理</div>
        <div className="sg-row draft-cleanup" data-setting-id="draft-cleanup" tabIndex={-1}>
          <div className="sg-info">
            <div className="sg-label">
              <span>输入框草稿</span>
              <span className="source-tag">仅本机存储</span>
            </div>
            <div className="sg-desc">
              本机最多保存 30 个会话的草稿文本和已就绪附件信息；清空草稿不会删除已上传文件。
            </div>
          </div>
          <div className="sg-ctrl">
            <button
              type="button"
              className="btn btn-danger"
              style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
              onClick={async () => {
                if (await confirmAction({
                  title: "清空所有会话的草稿？",
                  description: "将移除本机所有未发送的文字、引用和附件草稿，无法撤销。已上传的文件会保留。",
                  confirmLabel: "清空全部草稿", cancelLabel: "保留草稿", tone: "danger",
                })) clearAllDrafts();
              }}
            >
              清空全部草稿
            </button>
          </div>
        </div>
        </section>
      </details>
    </>
  );

  // ---------------- 模型服务页：顶部单行辅助模型 + 主从供应商管理 ----------------
  const m = activeProvider;
  const testModelId = m ? (testModels[m.id] ?? m.models[0] ?? "") : "";
  const testCheckKey = m && testModelId ? modelCheckKey(providerCheckTarget(m, testModelId)) : "";
  const testRes = testCheckKey ? testResults[testCheckKey] : undefined;
  const visionRes = testCheckKey ? visionTestResults[testCheckKey] : undefined;
  const discoveredEntry = m ? cardDiscoveredMap[m.id] : undefined;
  const utilitySelection = utilityModelState?.selection ?? null;
  const utilityFallbackBrand = utilitySelection
    ? resolveProviderBrand({
        id: utilitySelection.providerId,
        name: models.find((item) => item.id === utilitySelection.providerId)?.name,
      })
    : "generic";
  const utilityIconBrand = utilitySelection
    ? resolveModelBrand(utilitySelection.modelId, utilityFallbackBrand)
    : "generic";
  const utilityProviderLabel = utilitySelection
    ? (models.find((item) => item.id === utilitySelection.providerId)?.name ?? utilitySelection.providerId)
    : "";

  const presetCategories: Array<{ id: ProviderPresetCategory | "all"; label: string }> = [
    { id: "all", label: "全部" },
    { id: "local", label: "本地与路由" },
    { id: "cn", label: "国内主流" },
    { id: "global", label: "国际与聚合" },
    { id: "custom", label: "自定义" }
  ];

  const renderMagpieQuickStrip = () => (
    showMagpie && !currentMagpieProvider && (
      <section className="utility-strip magpie-quick-strip" aria-label="Magpie 本地路由快速接入">
        <div className="utility-summary">
          <div className="utility-summary-left">
            <ModelBrandIcon brand="magpie" size={15} />
            <span className="utility-summary-title">Magpie 本地路由</span>
            <span className={`risk-pill ${magpieRefreshing ? "" : magpieStatus?.online ? "ok" : "no"}`}>
              {probingMagpie
                ? "探测中…"
                : magpieStatus?.refreshing
                  ? magpieStatus.online
                    ? "◐ 上次在线 · 正在复检"
                    : magpieStatus.installed
                      ? "◐ 已安装 · 正在复检"
                      : "◐ 正在复检"
                  : magpieStatus?.online
                    ? `● 在线 · ${magpieRoutingGroupsCount} 路由组 / ${magpieStatus.models.length} 模型`
                    : magpieStatus?.installed
                      ? "● 已安装 · 未在线"
                      : magpieStatus?.configured
                        ? "○ 已配置 · 未在线"
                        : "○ 未在线"}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="btn btn-subtle"
              style={{ padding: "3px 9px", fontSize: "var(--ui-font-xs)" }}
              disabled={magpieRefreshing}
              onClick={() => void handleProbeMagpie()}
            >
              {magpieRefreshing ? "复检中…" : "↻ 探测"}
            </button>
            <button
              type="button"
              className="btn btn-accent"
              style={{ padding: "3px 10px", fontSize: "var(--ui-font-xs)" }}
              onClick={() => void handleToggleMagpieManager()}
            >
              {magpieManageOpen ? "收起同步" : "管理 / 同步 Magpie 模型"}
            </button>
          </div>
        </div>
        {magpieManageOpen && (
          <div className="utility-panel magpie-quick-panel">
            {renderMagpiePanel(true)}
          </div>
        )}
      </section>
    )
  );

  const renderMagpiePanel = (embedded = false) => (
    showMagpie && (
      <div className={embedded ? "magpie-embedded" : "ext-card magpie-card"} style={embedded ? undefined : { margin: "10px 16px" }}>
        {!embedded && (
        <div className="ext-top">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <ModelBrandIcon brand="magpie" size={16} />
            <strong>Magpie 本地路由</strong>
            <span className={`risk-pill ${magpieRefreshing ? "" : magpieStatus?.online ? "ok" : "no"}`}>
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
        )}
        <div className="magpie-meta-row">
          <span>路由地址：<code>{magpieStatus?.baseUrl || "http://127.0.0.1:3425/v1"}</code></span>
          <span>本地控制台：<code>{magpieStatus?.dashboardUrl || "http://127.0.0.1:3425"}</code></span>
          {magpieCheckedAtLabel && <span>上次探测：<code>{magpieCheckedAtLabel}</code></span>}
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
                      .filter((item) => item.isRoutingGroup)
                      .map((item) => item.id);
                    setSelectedMagpieIds(groups);
                  }}
                >
                  仅选路由组 ({magpieRoutingGroupsCount})
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                  onClick={() => setSelectedMagpieIds(filteredMagpieModels.map((item) => item.id))}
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
                    <label key={item.id} className={`magpie-model-row ${checked ? "selected" : ""}`}>
                      <input type="checkbox" checked={checked} onChange={() => handleToggleMagpieModel(item.id)} />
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
              <label style={{ display: "inline-flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: "var(--ui-font-sm)" }}>
                <input type="checkbox" checked={magpieIsDefault} onChange={(e) => setMagpieIsDefault(e.target.checked)} />
                <span>设为默认主模型</span>
              </label>
              <button
                type="button"
                className="btn btn-accent"
                disabled={syncingMagpie || selectedMagpieIds.length === 0}
                onClick={() => void handleSyncMagpie()}
              >
                {syncingMagpie ? "同步中…" : `一键同步到 CreaOne (${selectedMagpieIds.length})`}
              </button>
            </div>
          </div>
        )}
      </div>
    )
  );

  return (
    <>
      {/* 顶部工具条 */}
      <div className="models-toolbar-row" data-setting-id="model-api-key">
        <span className="models-toolbar-note">
          API Key 在本机加密保存；本地网关可留空。
        </span>
        <div className="models-toolbar-actions">
          <button
            type="button"
            className="btn btn-accent"
            onClick={() => {
              setPresetCategory("all");
              setPresetSearch("");
              openNewModelForm();
            }}
          >
            + 添加供应商
          </button>
        </div>
      </div>

      {/* 顶部单行全局辅助模型总览（点击「配置」展开详情表单，严格独立于主模型） */}
      <section className="utility-strip" aria-label="全局辅助模型">
        <div className="utility-summary">
          <div className="utility-summary-left">
            <span className="utility-summary-title">全局辅助模型</span>
            {utilitySelection ? (
              <>
                <span className="utility-summary-model">
                  <ModelBrandIcon brand={utilityIconBrand} size={14} />
                  <span>{utilitySelection.modelId}</span>
                </span>
                <span className="utility-summary-src">· {utilityProviderLabel}</span>
              </>
            ) : (
              <span className="utility-summary-src">未指定（提示词润色 · 会话标题 · 上下文摘要）</span>
            )}
            <span className={`source-tag ${utilityModelState?.availability === "ready" ? "builtin" : ""}`}>
              {utilityModelState?.availability === "ready"
                ? "已就绪"
                : utilityModelState?.availability === "unconfigured"
                  ? "未配置"
                  : utilityModelState
                    ? "不可用"
                    : "读取中"}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-subtle"
            style={{ padding: "3px 10px", fontSize: "var(--ui-font-xs)" }}
            onClick={() => setUtilityExpanded((prev) => !prev)}
          >
            {utilityExpanded ? "收起" : "配置"}
          </button>
        </div>

        {utilityExpanded && (
          <div className="utility-panel">
            {utilityModelState && utilityModelState.availability !== "ready" &&
              utilityModelState.availability !== "unconfigured" && (
              <div className="magpie-offline-note">{utilityModelState.detail}</div>
            )}
            <div className="utility-grid">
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
                  onChange={(event) => setUtilityModelId(event.target.value)}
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
        )}
      </section>

      {/* 已有普通供应商但尚未建立 Magpie 供应商时，保留独立的精简探测/同步入口 */}
      {models.length > 0 && renderMagpieQuickStrip()}

      {/* 主从式供应商管理与模型表格 */}
      {models.length === 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="phase-placeholder">
            {showMagpie
              ? "添加模型供应商，或从下方的 Magpie 本地路由同步模型。"
              : "添加模型供应商后即可开始对话。"}
          </div>
          {renderMagpiePanel()}
        </div>
      ) : (
        <div className="prov-layout">
          {/* 左栏：紧凑供应商列表 */}
          <div className="prov-list-pane">
            <div className="prov-search-box">
              <input
                type="text"
                value={providerSearch}
                onChange={(e) => setProviderSearch(e.target.value)}
                placeholder="搜索供应商或模型…"
                aria-label="搜索供应商或模型"
              />
            </div>
            <div className="prov-list" role="listbox" aria-label="已配置供应商">
              {filteredProviders.map((prov) => {
                const isSelected = m?.id === prov.id;
                const isUtility = utilityModelState?.selection?.providerId === prov.id;
                const isMagpieProv = isMagpieModelProvider(prov);
                const readyDot = prov.hasApiKey || isLoopbackBaseUrl(prov.baseUrl) ? "ok" : "warn";
                return (
                  <button
                    key={prov.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`prov-row${isSelected ? " active" : ""}`}
                    onClick={() => setSelectedProviderId(prov.id)}
                  >
                    <ProviderBrandIcon
                      provider={{
                        id: prov.id,
                        name: prov.name,
                        baseUrl: prov.baseUrl,
                        apiType: prov.apiType,
                        isMagpie: isMagpieProv
                      }}
                      size={17}
                    />
                    <div className="prov-row-info">
                      <div className="prov-row-name">
                        <span>{prov.name}</span>
                        {prov.isDefault && <span className="source-tag builtin" style={{ padding: "0 5px", fontSize: "var(--ui-font-xxs)" }}>默认</span>}
                        {isUtility && <span className="source-tag team" style={{ padding: "0 5px", fontSize: "var(--ui-font-xxs)" }}>辅助</span>}
                      </div>
                      <div className="prov-row-sub">
                        <span className={`prov-dot ${readyDot}`} />
                        <span>{prov.hasApiKey ? "已加密" : isLoopbackBaseUrl(prov.baseUrl) ? "免密网关" : "未设 Key"}</span>
                        <span>·</span>
                        <span>{prov.models.length} 模型</span>
                      </div>
                    </div>
                  </button>
                );
              })}
              {filteredProviders.length === 0 && (
                <div style={{ padding: "18px 8px", textAlign: "center", fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
                  没有匹配的供应商
                </div>
              )}
            </div>
          </div>

          {/* 右栏：选中供应商详情与紧凑模型表 */}
          {!m ? (
            <div className="prov-detail-pane prov-detail-empty">
              <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)" }}>
                {providerSearch.trim()
                  ? `未找到匹配「${providerSearch.trim()}」的供应商或模型`
                  : "请选择左侧供应商查看详情"}
              </div>
              {providerSearch.trim() && (
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 12px", fontSize: "var(--ui-font-xs)" }}
                  onClick={() => setProviderSearch("")}
                >
                  清空搜索
                </button>
              )}
            </div>
          ) : (
            <div className="prov-detail-pane">
              <div className="pd-head">
                <div className="pd-title-wrap">
                  <ProviderBrandIcon
                    provider={{
                      id: m.id,
                      name: m.name,
                      baseUrl: m.baseUrl,
                      apiType: m.apiType,
                      isMagpie: isMagpieModelProvider(m)
                    }}
                    size={20}
                  />
                  <div>
                    <div className="pd-title">{m.name}</div>
                    <div className="pd-subtitle">
                      {m.apiType}
                      {m.isDefault ? " · 默认主模型" : ""}
                      {utilityModelState?.selection?.providerId === m.id ? ` · 辅助模型：${utilityModelState.selection.modelId}` : ""}
                    </div>
                  </div>
                </div>
                <div className="pd-actions">
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "4px 9px", fontSize: "var(--ui-font-xs)" }}
                    disabled={refreshingProviderId === m.id}
                    onClick={() => void handleRefreshProviderModels(m)}
                  >
                    {refreshingProviderId === m.id ? "拉取中…" : "↻ 刷新模型"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "4px 9px", fontSize: "var(--ui-font-xs)" }}
                    disabled={checkingSpecs}
                    onClick={() => void handleCheckSpecs()}
                    title="检查并刷新 models.dev 动态规格库（不会发送任何 API Key）"
                  >
                    {checkingSpecs ? "检查中…" : "检查规格"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "4px 9px", fontSize: "var(--ui-font-xs)" }}
                    onClick={() => openEditModelForm(m)}
                  >
                    编辑
                  </button>
                  <div className="pd-more-wrap">
                    <button
                      type="button"
                      className="btn btn-subtle"
                      aria-label="更多供应商操作"
                      aria-expanded={moreMenuOpen}
                      style={{ padding: "4px 7px" }}
                      onClick={() => setMoreMenuOpen((prev) => !prev)}
                    >
                      <MoreHorizontal size={15} />
                    </button>
                    {moreMenuOpen && (
                      <div className="pd-more-menu" role="menu">
                        <button
                          type="button"
                          role="menuitem"
                          disabled={m.isDefault}
                          onClick={() => {
                            setMoreMenuOpen(false);
                            void handleSetDefaultProvider(m);
                          }}
                        >
                          {m.isDefault ? "已是默认主模型" : "设为默认主模型"}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="danger"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            void handleDeleteProviderWithConfirm(m);
                          }}
                        >
                          删除供应商…
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="pd-meta-strip">
                <span>接口地址：<code>{m.baseUrl}</code></span>
                <span>
                  密钥：<code>{m.hasApiKey ? (m.maskedKey || "safeStorage 已加密") : isLoopbackBaseUrl(m.baseUrl) ? "本机免密网关" : "未设置 Key"}</code>
                </span>
                {catalogStatus && (
                  <span title={`来源：${catalogStatus.source}${catalogStatus.lastError ? `\n最近错误：${catalogStatus.lastError}` : ""}`}>
                    规格库：{catalogStatus.available
                      ? `models.dev${catalogStatus.fetchedAt ? ` · 更新于 ${new Date(catalogStatus.fetchedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })}` : ""}（${catalogStatus.providerCount} 厂商/${catalogStatus.modelCount} 模型${catalogStatus.stale ? " · 待更新" : ""}）`
                      : "未拉取（离线可用）"}
                  </span>
                )}
                <span className="pd-currency-bar">
                  <span className="pd-currency-label">费用显示：</span>
                  <span
                    className="pd-currency-segmented"
                    role="radiogroup"
                    aria-label="全局费用显示币种"
                    data-testid="global-display-currency"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={costDisplayConfig.displayCurrency === "USD"}
                      disabled={savingCostDisplay}
                      onClick={() => {
                        if (costDisplayConfig.displayCurrency !== "USD") {
                          void saveCostDisplayConfig({ displayCurrency: "USD" });
                        }
                      }}
                    >
                      美元 $
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={costDisplayConfig.displayCurrency === "CNY"}
                      disabled={savingCostDisplay}
                      onClick={() => {
                        if (costDisplayConfig.displayCurrency !== "CNY") {
                          void saveCostDisplayConfig({ displayCurrency: "CNY" });
                        }
                      }}
                    >
                      人民币 ¥
                    </button>
                  </span>
                </span>
              </div>

              {costDisplayConfig.displayCurrency === "CNY" && (
                <div className="pd-cny-rate-panel" data-testid="cny-rate-panel">
                  <span className="pd-cny-rate-info" style={{ color: exchangeRateStatus?.unavailable || exchangeRateStatus?.stale ? "var(--amber)" : "var(--text-muted)" }}>
                    {(() => {
                      const usdCny = exchangeRateStatus?.rates.find(r => r.from === "USD" && r.to === "CNY");
                      if (!usdCny) return `汇率：${formatExchangeRateSourceLabel(exchangeRateStatus?.source)}`;
                      return `1 USD = ${usdCny.rate} CNY（${formatExchangeRateSourceLabel(usdCny.source)}${usdCny.effectiveDate ? ` · ${usdCny.effectiveDate}` : ""}）`;
                    })()}
                  </span>
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "2px 7px", fontSize: "var(--ui-font-xs)" }}
                    disabled={savingCostDisplay}
                    onClick={() => void refreshExchangeRates()}
                    title="刷新 USD/CNY 参考汇率（本地缓存 12 小时，不会改写历史账本原值）"
                  >
                    刷新汇率
                  </button>
                  <input
                    type="number"
                    step="0.0001"
                    min="0.01"
                    max="1000"
                    aria-label="手动覆盖 USD 转 CNY 汇率"
                    placeholder="手动汇率"
                    value={manualRateDraft}
                    onChange={(e) => setManualRateDraft(e.target.value)}
                    style={{ width: 78, height: 24, fontSize: "var(--ui-font-xs)", padding: "0 5px" }}
                  />
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "2px 7px", fontSize: "var(--ui-font-xs)" }}
                    disabled={savingCostDisplay}
                    onClick={() => {
                      const val = Number(manualRateDraft);
                      if (manualRateDraft.trim() === "") {
                        void saveCostDisplayConfig({ exchangeRateMode: "auto", manualUsdToCnyRate: null });
                        return;
                      }
                      if (!Number.isFinite(val) || val <= 0 || val > 1000) {
                        pushToast("请输入有效的 USD→CNY 正数汇率", "error");
                        return;
                      }
                      void saveCostDisplayConfig({ exchangeRateMode: "manual", manualUsdToCnyRate: val });
                    }}
                  >
                    {manualRateDraft.trim() === "" && costDisplayConfig.exchangeRateMode === "manual" ? "恢复自动" : "应用汇率"}
                  </button>
                </div>
              )}

              <div className="pd-test-bar">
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
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-xs)" }}
                  disabled={testingKey !== null || !testModelId}
                  onClick={() => void handleTestProvider(m, testModelId)}
                  title="点击后才会向该模型发送最多三次极短的真实请求（可能产生少量 API 费用）；工具只验证名称与参数，不执行任何动作"
                >
                  {testingKey !== null ? "测试中…" : "测试模型"}
                </button>
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ padding: "4px 10px", fontSize: "var(--ui-font-xs)" }}
                  disabled={testingVisionKey !== null || !testModelId}
                  onClick={() => void handleTestProviderVision(m, testModelId)}
                  title="使用程序合成小图检测图片理解能力（不读取屏幕、本地文件或会话内容）；可能消耗少量 Token"
                >
                  {testingVisionKey === testCheckKey ? "检测图片中…" : "测试图片能力"}
                </button>
              </div>

              {(testRes || visionRes) && (
                <div className="pd-checks-wrap">
                  {testRes && <ModelCheckPanel report={testRes} />}
                  {visionRes && <VisionCheckPanel report={visionRes} />}
                </div>
              )}

              {discoveredEntry && (
                <div style={{ padding: "8px 16px" }}>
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
                </div>
              )}

              <div className="pd-models-head">
                <span>模型清单（{m.models.length}）</span>
                <span>上下文 / 来源 / 视觉</span>
              </div>

              {m.models.map((modelId) => {
                const key = buildModelKey(m.id, modelId);
                const unifiedSpec = specsByKey[key];
                const { resolution, offlineEstimated } = resolveProviderModelContext(m.id, modelId);
                const visionBadge = formatVisionCapabilityBadge(unifiedSpec?.capabilities.vision ?? modelContextWindows[key]?.vision);
                const priceTag = formatModelPriceTag(unifiedSpec?.pricing, costDisplay);
                const lifecycle = unifiedSpec?.lifecycle;
                const displayName = lifecycle?.customName || modelId;
                const caps = unifiedSpec?.capabilities;
                const currentInputValue =
                  key in ctxOverrideDrafts
                    ? ctxOverrideDrafts[key]
                    : resolution.source === "user"
                      ? String(resolution.tokens)
                      : "";
                const specDraft = specDrafts[key] ?? {
                  maxInput: caps?.maxInputTokens.value !== undefined ? String(caps.maxInputTokens.value) : "",
                  maxOutput: caps?.maxOutputTokens.value !== undefined ? String(caps.maxOutputTokens.value) : "",
                  customName: lifecycle?.customName ?? "",
                };
                const pricingDraft = pricingDrafts[key] ?? {
                  currency: unifiedSpec?.pricing.currency ?? "USD",
                  billingMode: unifiedSpec?.pricing.billingMode ?? "payg",
                  inputPerMillion: unifiedSpec?.pricing.inputPerMillion !== undefined ? String(unifiedSpec.pricing.inputPerMillion) : "",
                  outputPerMillion: unifiedSpec?.pricing.outputPerMillion !== undefined ? String(unifiedSpec.pricing.outputPerMillion) : "",
                  cacheReadPerMillion: unifiedSpec?.pricing.cacheReadPerMillion !== undefined ? String(unifiedSpec.pricing.cacheReadPerMillion) : "",
                  cacheWritePerMillion: unifiedSpec?.pricing.cacheWritePerMillion !== undefined ? String(unifiedSpec.pricing.cacheWritePerMillion) : "",
                  note: unifiedSpec?.pricing.note ?? "",
                };
                const isDirty =
                  key in ctxOverrideDrafts &&
                  ctxOverrideDrafts[key].trim() !==
                    (resolution.source === "user" ? String(resolution.tokens) : "");
                const isSaving = savingCtxKey === key || savingSpecKey === key;
                const isEditing = editingCtxKey === key;
                const provBrand = resolveProviderBrand({
                  id: m.id,
                  name: m.name,
                  baseUrl: m.baseUrl,
                  apiType: m.apiType,
                  isMagpie: isMagpieModelProvider(m)
                });
                const modelBrand = resolveModelBrand(modelId, provBrand);

                const unitSymbol = (() => {
                  const c = (pricingDraft.currency || "USD").trim().toUpperCase();
                  if (c === "CNY" || c === "RMB") return "¥";
                  if (c === "USD") return "$";
                  if (c === "EUR") return "€";
                  if (c === "GBP") return "£";
                  return c;
                })();
                const detailTooltipLines = [
                  formatContextWindowTooltip(resolution, { offlineEstimated }),
                  `上下文来源：${formatContextWindowSourceLabel(resolution.source)}`,
                  caps?.reasoning.value?.supported ? `推理：支持${caps.reasoning.detail ? `（${caps.reasoning.detail}）` : ""}` : "",
                  caps?.supportsTools.value === true ? `工具调用：支持` : "",
                  visionBadge.tooltip,
                  priceTag.tooltip,
                  caps?.routingMemberCapabilities?.summary ? `路由成员差异：${caps.routingMemberCapabilities.summary}` : "",
                ].filter(Boolean).join("\n");

                return (
                  <div key={modelId} className="pd-model-row" style={lifecycle?.hidden ? { opacity: 0.65 } : undefined}>
                    <div className="pd-model-main">
                      <div className="pd-model-left" title={detailTooltipLines}>
                        <ModelBrandIcon brand={modelBrand} size={15} />
                        <span className="pd-model-id">{displayName}</span>
                        {lifecycle?.availability === "unavailable" && (
                          <span className="vision-cap-tag is-unsupported" title="最近一次只读发现未返回该模型，已保留配置避免破坏引用">暂不可用</span>
                        )}
                        {lifecycle?.hidden && (
                          <span className="source-tag" title="用户已隐藏，新选择入口已排除，刷新模型不会自动恢复">已隐藏</span>
                        )}
                        {(resolution.conflict || caps?.routingMemberCapabilities?.summary) && (
                          <span
                            className="model-ctx-conflict"
                            title={caps?.routingMemberCapabilities?.summary
                              ? `路由组成员差异：${caps.routingMemberCapabilities.summary}`
                              : `发现值 ${formatContextWindowTag(resolution.conflict!.tokens)} 与当前规格 ${formatContextWindowTag(resolution.tokens)} 不一致`}
                          >
                            ⚠
                          </span>
                        )}
                      </div>
                      <div className="pd-model-right">
                        <span className="model-ctx-tag" title={`来源：${formatContextWindowSourceLabel(resolution.source)}`}>
                          {formatContextWindowTag(resolution.tokens)}
                        </span>
                        <span
                          className={`source-tag ${priceTag.tone === "verified" ? "local" : priceTag.tone === "free" ? "builtin" : priceTag.tone === "reference" || priceTag.tone === "subscription" ? "team" : ""}`}
                          title={priceTag.tooltip}
                        >
                          {priceTag.label}
                        </span>
                        <span className={`vision-cap-tag is-${visionBadge.tone}`} title={visionBadge.tooltip}>
                          {visionBadge.label}
                        </span>
                        <button
                          type="button"
                          className={`pd-model-edit-btn${isEditing ? " active" : ""}`}
                          aria-label={`配置 ${modelId} 上下文覆盖与推理能力`}
                          title={isEditing ? "收起配置" : "编辑规格 / 价格 / 能力锁定"}
                          disabled={isSaving}
                          onClick={() => setEditingCtxKey(isEditing ? null : key)}
                        >
                          <Pencil size={13} />
                        </button>
                      </div>
                    </div>

                    {isEditing && (
                      <div className="pd-model-editor">
                        <div className="ms-editor-section" style={{ borderTop: 0, paddingTop: 0 }}>
                          <div className="ms-editor-section-head">
                            <span>规格与来源（上下文来源：{formatContextWindowSourceLabel(resolution.source)}）</span>
                            <div className="ms-editor-actions">
                              {caps?.reasoning.value?.supported && (
                                <span className="source-tag local">支持推理</span>
                              )}
                              {caps?.supportsTools.value === true && (
                                <span className="source-tag">支持工具</span>
                              )}
                              {caps?.supportsStructuredOutput.value === true && (
                                <span className="source-tag">结构化输出</span>
                              )}
                            </div>
                          </div>
                          <div className="ms-editor-grid">
                            <div className="ms-field">
                              <label htmlFor={`${key}-ctx`}>总上下文 (tok)</label>
                              <input
                                id={`${key}-ctx`}
                                type="text"
                                inputMode="numeric"
                                className="form-input model-ctx-input"
                                value={currentInputValue}
                                disabled={isSaving}
                                aria-label={`${modelId} 总上下文窗口覆盖 tokens`}
                                placeholder="例如 128000"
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
                            </div>
                            <div className="ms-field">
                              <label htmlFor={`${key}-name`}>自定义显示名</label>
                              <input
                                id={`${key}-name`}
                                type="text"
                                className="form-input model-ctx-input"
                                value={specDraft.customName}
                                placeholder={modelId}
                                onChange={(e) => setSpecDrafts((prev) => ({ ...prev, [key]: { ...specDraft, customName: e.target.value } }))}
                              />
                            </div>
                            <div className="ms-field">
                              <label htmlFor={`${key}-maxin`}>最大输入 (tok)</label>
                              <input
                                id={`${key}-maxin`}
                                type="text"
                                inputMode="numeric"
                                className="form-input model-ctx-input"
                                value={specDraft.maxInput}
                                placeholder="例如 128000"
                                onChange={(e) => setSpecDrafts((prev) => ({ ...prev, [key]: { ...specDraft, maxInput: e.target.value } }))}
                              />
                            </div>
                            <div className="ms-field">
                              <label htmlFor={`${key}-maxout`}>最大输出 (tok)</label>
                              <input
                                id={`${key}-maxout`}
                                type="text"
                                inputMode="numeric"
                                className="form-input model-ctx-input"
                                value={specDraft.maxOutput}
                                placeholder="例如 32768"
                                onChange={(e) => setSpecDrafts((prev) => ({ ...prev, [key]: { ...specDraft, maxOutput: e.target.value } }))}
                              />
                            </div>
                          </div>
                          <div className="ms-editor-actions">
                            <button
                              type="button"
                              className="btn btn-subtle"
                              style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                              disabled={isSaving || !isDirty}
                              onClick={() => void handleSaveContextOverride(m.id, modelId)}
                            >
                              {isSaving ? "保存中…" : "保存总上下文"}
                            </button>
                            {resolution.source === "user" && (
                              <button
                                type="button"
                                className="btn btn-subtle"
                                style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                                disabled={isSaving}
                                onClick={() => void handleResetContextOverride(m.id, modelId)}
                              >
                                恢复上下文自动
                              </button>
                            )}
                            <button type="button" className="btn btn-subtle" style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                              disabled={isSaving} onClick={() => void handleSaveExtendedSpec(m.id, modelId)}>
                              保存并锁定规格
                            </button>
                            <button type="button" className="btn btn-subtle" style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                              disabled={isSaving} onClick={() => void handleToggleModelHidden(m.id, modelId, !lifecycle?.hidden)}>
                              {lifecycle?.hidden ? "取消隐藏" : "隐藏模型"}
                            </button>
                          </div>
                        </div>

                        <div className="ms-editor-section">
                          <div className="ms-editor-section-head">
                            <span>图片理解能力（手动声明 ≠ 实测已验证）</span>
                            <span>当前：{visionBadge.label}</span>
                          </div>
                          <div className="ms-editor-actions">
                            {([
                              { key: "auto", label: "自动识别", value: null, active: caps?.vision.source !== "user" },
                              { key: "yes", label: "手动支持", value: true, active: caps?.vision.source === "user" && caps.vision.support === "supported" },
                              { key: "no", label: "手动不支持", value: false, active: caps?.vision.source === "user" && caps.vision.support === "unsupported" },
                            ] as const).map((opt) => (
                              <button
                                key={opt.key}
                                type="button"
                                className="btn btn-subtle"
                                aria-pressed={opt.active}
                                disabled={isSaving}
                                style={{
                                  padding: "2px 8px",
                                  fontSize: "var(--ui-font-caption)",
                                  ...(opt.active ? {
                                    borderColor: "var(--accent)",
                                    color: "var(--accent)",
                                    background: "color-mix(in srgb, var(--accent) 12%, transparent)",
                                  } : {}),
                                }}
                                onClick={() => void handleSetManualVision(m.id, modelId, opt.value)}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        {m.apiType === "openai-compatible" && (
                          <div className="ms-editor-section">
                            <div className="ms-editor-section-head">
                              <span>推理能力（reasoning_effort）</span>
                            </div>
                            <div className="ms-editor-actions">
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
                            </div>
                            <span style={{ fontSize: "var(--ui-font-xxs)", color: "var(--text-muted)" }}>
                              仅在确认上游支持后开启；未声明的档位保持“自动”，不发送推理参数。
                            </span>
                          </div>
                        )}

                        <div className="ms-editor-section">
                          <div className="ms-editor-section-head">
                            <span>价格配置（每百万 Token）</span>
                            <span>来源：{formatPricingSourceLabel(unifiedSpec?.pricing.source)} · {formatBillingModeLabel(unifiedSpec?.pricing.billingMode)}</span>
                          </div>
                          <div className="ms-editor-grid">
                            <div className="ms-field">
                              <label htmlFor={`${key}-cur`}>币种（ISO）</label>
                              <input
                                id={`${key}-cur`}
                                type="text"
                                className="form-input model-ctx-input"
                                value={pricingDraft.currency}
                                placeholder="USD / CNY"
                                onChange={(e) => setPricingDrafts((prev) => ({ ...prev, [key]: { ...pricingDraft, currency: e.target.value } }))}
                              />
                            </div>
                            <div className="ms-field">
                              <label htmlFor={`${key}-mode`}>计费模式</label>
                              <Select
                                id={`${key}-mode`}
                                className="model-test-select"
                                aria-label={`${modelId} 计费模式`}
                                value={pricingDraft.billingMode}
                                onChange={(e) => setPricingDrafts((prev) => ({ ...prev, [key]: { ...pricingDraft, billingMode: e.target.value as BillingMode } }))}
                              >
                                <Select.Option value="payg">按量</Select.Option>
                                <Select.Option value="free">免费</Select.Option>
                                <Select.Option value="subscription">订阅/Token Plan</Select.Option>
                                <Select.Option value="prepaid">预付额度</Select.Option>
                                <Select.Option value="unknown">未知</Select.Option>
                              </Select>
                            </div>
                            <div className="ms-field">
                              <label htmlFor={`${key}-pin`}>输入单价 ({unitSymbol}/M)</label>
                              <input id={`${key}-pin`} type="text" inputMode="decimal" className="form-input model-ctx-input" placeholder="如 2.0"
                                value={pricingDraft.inputPerMillion}
                                onChange={(e) => setPricingDrafts((prev) => ({ ...prev, [key]: { ...pricingDraft, inputPerMillion: e.target.value } }))} />
                            </div>
                            <div className="ms-field">
                              <label htmlFor={`${key}-pout`}>输出单价 ({unitSymbol}/M)</label>
                              <input id={`${key}-pout`} type="text" inputMode="decimal" className="form-input model-ctx-input" placeholder="如 8.0"
                                value={pricingDraft.outputPerMillion}
                                onChange={(e) => setPricingDrafts((prev) => ({ ...prev, [key]: { ...pricingDraft, outputPerMillion: e.target.value } }))} />
                            </div>
                            <div className="ms-field">
                              <label htmlFor={`${key}-pread`}>缓存读 ({unitSymbol}/M)</label>
                              <input id={`${key}-pread`} type="text" inputMode="decimal" className="form-input model-ctx-input" placeholder="如 0.2"
                                value={pricingDraft.cacheReadPerMillion}
                                onChange={(e) => setPricingDrafts((prev) => ({ ...prev, [key]: { ...pricingDraft, cacheReadPerMillion: e.target.value } }))} />
                            </div>
                            <div className="ms-field">
                              <label htmlFor={`${key}-pwrite`}>缓存写 ({unitSymbol}/M)</label>
                              <input id={`${key}-pwrite`} type="text" inputMode="decimal" className="form-input model-ctx-input" placeholder="如 3.0"
                                value={pricingDraft.cacheWritePerMillion}
                                onChange={(e) => setPricingDrafts((prev) => ({ ...prev, [key]: { ...pricingDraft, cacheWritePerMillion: e.target.value } }))} />
                            </div>
                          </div>
                          <div className="ms-editor-actions">
                            <button type="button" className="btn btn-subtle" style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                              disabled={isSaving} onClick={() => void handleSaveModelPricing(m.id, modelId)}>
                              保存价格并锁定
                            </button>
                            {(unifiedSpec?.pricing.source === "user" || unifiedSpec?.pricing.source === "subscription") && (
                              <button type="button" className="btn btn-subtle" style={{ padding: "3px 8px", fontSize: "var(--ui-font-xs)" }}
                                disabled={isSaving} onClick={() => void handleResetModelPricing(m.id, modelId)}>
                                恢复自动
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {isMagpieModelProvider(m) && renderMagpiePanel()}

              <div className="pd-hint">
                「测试模型」和「测试图片能力」仅在点击后发送极短真实请求，可能产生少量 API 费用（Token）；不会自动运行。图片能力检测使用程序合成小图，不读取屏幕、本地文件或会话内容。
                <details className="ctx-priority-banner" style={{ marginTop: 8 }}>
                  <summary>如何确定上下文窗口大小？</summary>
                  手动覆盖（总上下文窗口） &gt; 当前连接接口上报（<code>/models</code>，含 Magpie 路由） &gt; 供应商默认 &gt; 已核实的精确官方型号规格 &gt; 未知型号临时预算（128K）。
                </details>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 新增 / 编辑模型供应商弹窗（30 个官方厂商预设 + 分类筛选 + 搜索） */}
      {modelFormOpen && (
        <div
          className="model-form-inline-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={editingModelId ? "编辑模型供应商" : "新增模型供应商"}
          onClick={() => void requestCloseModelForm()}
        >
          <form
            className="model-form-modal-card"
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveModel}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong>{editingModelId ? "编辑模型供应商" : `添加模型供应商（${visibleProviderPresets.length} 个预设）`}</strong>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭"
                onClick={() => void requestCloseModelForm()}
              >
                <X size={16} />
              </button>
            </div>

            <div className="model-form-modal-scroll">
              <div className="form-grid">
                {!editingModelId && (
                  <div className="form-field">
                    <div className="preset-filter-bar">
                      <div className="slim-mp-search-wrap" style={{ flex: "1 1 180px", height: 28 }}>
                        <Search size={13} aria-hidden="true" />
                        <input
                          type="text"
                          className="slim-mp-search"
                          value={presetSearch}
                          onChange={(e) => setPresetSearch(e.target.value)}
                          placeholder="搜索厂商、域名或常用模型…"
                        />
                      </div>
                      <div className="preset-cat-pills" role="group" aria-label="预设分类">
                        {presetCategories.map((cat) => (
                          <button
                            key={cat.id}
                            type="button"
                            className={`preset-cat-btn${presetCategory === cat.id ? " active" : ""}`}
                            onClick={() => setPresetCategory(cat.id)}
                          >
                            {cat.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="preset-grid-slim">
                      {filteredProviderPresets.map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          className={`preset-tile${selectedPresetId === preset.id ? " active" : ""}`}
                          title={`${preset.label} · ${preset.baseUrl}`}
                          onClick={() => applyModelPreset(preset)}
                        >
                          <ModelBrandIcon brand={preset.brand} size={15} />
                          <span className="preset-tile-name">{preset.label}</span>
                          <span className="preset-tile-tag">{preset.tag}</span>
                        </button>
                      ))}
                      {filteredProviderPresets.length === 0 && (
                        <div style={{ gridColumn: "1 / -1", padding: "14px", textAlign: "center", fontSize: "var(--ui-font-xs)", color: "var(--text-muted)" }}>
                          未匹配到预设，可切换至「自定义」手动填写
                        </div>
                      )}
                    </div>
                    {presetHint && <div className="preset-hint">{presetHint}</div>}
                  </div>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 172px", gap: 8 }}>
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

                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer", fontSize: "var(--ui-font-sm)" }}>
                  <input
                    type="checkbox"
                    checked={isDefaultModel}
                    onChange={(e) => setIsDefaultModel(e.target.checked)}
                  />
                  <span>设为默认主模型</span>
                </label>
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, borderTop: "1px solid var(--border-hairline)", paddingTop: 10 }}>
              <button type="button" className="btn btn-subtle" onClick={() => void requestCloseModelForm()}>
                取消
              </button>
              <button type="submit" className="btn btn-accent" disabled={savingModel}>
                {savingModel ? "加密保存中…" : "保存配置"}
              </button>
            </div>
          </form>
        </div>
      )}
      {syncPreview && (
        <dialog
          ref={syncDialogRef}
          className="usage-dialog"
          aria-label="模型同步差异预览"
          onClose={() => setSyncPreview(null)}
          onClick={(e) => { if (e.target === syncDialogRef.current) setSyncPreview(null); }}
        >
          <div style={{ minWidth: 420, maxWidth: 640 }}>
            <header>
              <h2>模型同步差异 · {syncPreview.providerName}</h2>
              <button className="icon-btn" type="button" aria-label="关闭同步预览" onClick={() => setSyncPreview(null)}>
                <X size={16} />
              </button>
            </header>
            <div className="usage-note" style={{ maxHeight: 380, overflowY: "auto", display: "grid", gap: 10 }}>
              <div>
                <strong>新增模型（{syncPreview.added.length}）</strong>
                {syncPreview.added.length === 0 ? <div style={{ color: "var(--text-muted)" }}>无新增模型</div> : (
                  <div style={{ display: "grid", gap: 4, marginTop: 4 }}>
                    {syncPreview.added.map((item) => (
                      <label key={item.id} style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={syncAddIds.includes(item.id)}
                          onChange={(e) => setSyncAddIds((prev) => e.target.checked ? [...new Set([...prev, item.id])] : prev.filter((x) => x !== item.id))}
                        />
                        <span>{item.displayName || item.id}</span>
                        {typeof item.contextWindow === "number" && item.contextWindow > 0 && (
                          <span className="model-ctx-tag">{formatContextWindowTag(item.contextWindow)}</span>
                        )}
                      </label>
                    ))}
                  </div>
                )}
              </div>

              {syncPreview.changed.length > 0 && (
                <div>
                  <strong>规格变化（{syncPreview.changed.length}）</strong>
                  <div style={{ display: "grid", gap: 4, marginTop: 4 }}>
                    {syncPreview.changed.map((diff) => (
                      <div key={diff.modelId}>
                        <code>{diff.modelId}</code>：
                        {diff.fields.map((f) => `${f.label} ${f.before} → ${f.after}${f.locked ? "（已锁定不覆盖）" : ""}`).join("；")}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {syncPreview.unavailable.length > 0 && (
                <div>
                  <strong>暂不可用/下架（{syncPreview.unavailable.length}，默认仅标记不删除）</strong>
                  <div style={{ display: "grid", gap: 6, marginTop: 4 }}>
                    {syncPreview.unavailable.map((item) => {
                      const hasDeps = item.dependencies.length > 0;
                      return (
                        <div key={item.modelId}>
                          <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: hasDeps ? "not-allowed" : "pointer", opacity: hasDeps ? 0.78 : 1 }}>
                            <input
                              type="checkbox"
                              disabled={hasDeps}
                              checked={!hasDeps && syncRemoveIds.includes(item.modelId)}
                              onChange={(e) => setSyncRemoveIds((prev) => e.target.checked ? [...new Set([...prev, item.modelId])] : prev.filter((x) => x !== item.modelId))}
                            />
                            <span>
                              {item.customName || item.modelId}
                              {hasDeps ? "（已被引用，仅保留为暂不可用）" : "（勾选则确认移除）"}
                            </span>
                          </label>
                          {hasDeps && (
                            <div style={{ marginLeft: 20, fontSize: "var(--ui-font-xxs)", color: "var(--warning, #d97706)" }}>
                              受影响引用：{item.dependencies.map((d) => d.label).join("、")}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {syncPreview.hiddenModels.length > 0 && (
                <div>
                  <strong>已隐藏模型（{syncPreview.hiddenModels.length}，默认不自动恢复）</strong>
                  <div style={{ display: "grid", gap: 4, marginTop: 4 }}>
                    {syncPreview.hiddenModels.map((item) => (
                      <label key={item.modelId} style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={syncRestoreIds.includes(item.modelId)}
                          onChange={(e) => setSyncRestoreIds((prev) => e.target.checked ? [...new Set([...prev, item.modelId])] : prev.filter((x) => x !== item.modelId))}
                        />
                        <span>{item.customName || item.modelId}{item.reappeared ? "（远端已重新出现）" : ""}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {syncPreview.lockedFields.length > 0 && (
                <div>
                  <strong>手动锁定保护（{syncPreview.lockedFields.length}）</strong>
                  <div style={{ color: "var(--text-muted)", fontSize: "var(--ui-font-xs)" }}>
                    {syncPreview.lockedFields.map((item) => `${item.modelId}: ${item.fields.join("/")}`).join("；")}
                  </div>
                </div>
              )}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
              <button type="button" className="btn btn-subtle" onClick={() => setSyncPreview(null)}>取消</button>
              <button type="button" className="btn btn-accent" disabled={applyingSync} onClick={() => void handleApplySync()}>
                {applyingSync ? "写入中…" : "确认并事务应用"}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
};
