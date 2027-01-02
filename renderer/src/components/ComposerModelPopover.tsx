/**
 * 重构后的双栏模型与引擎选择弹层（Portal 挂载，防裁切、防遮挡）。
 *
 * 结构：
 * - 顶部：Agent 引擎切换胶囊栏 + 全局搜索框（支持按模型名、供应商名、连接名过滤）；
 * - 左栏：最近使用、原生 Agent 模型与 CreaOne 模型连接分组（明确区分，Magpie 多分组独立展示）；
 * - 右栏：单行清爽模型列表（模型品牌图标 + 模型名 + 次级信息 + 选中 ✓），复合键绝不合并同名模型；
 * - 底部：仅展示当前引擎 + 模型真实支持的推理强度档位（不支持时明确提示不可用）。
 * - 窄视口（< 560px）自动退化为单栏分级列表，支持 ↑/↓、Enter、Esc 与打开自动滚动定位。
 */

import { focusAdjacentButton } from "../utils/buttonNavigation";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronLeft, Search } from "lucide-react";
import type {
  HarnessId,
  HarnessInfo,
  MagpieModelItem,
  PublicAgentModelConnection,
  ReasoningLevel,
  SettingsTabType,
  UnifiedModelSpecItem,
} from "../types/contract";
import { apiClient } from "../api/client";
import { formatModelPriceTag } from "../utils/costFormat";
import { useCostDisplay } from "../hooks/useCostDisplay";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import type { SwitchSessionHarnessOptions } from "../utils/harnessModelSelection";
import { resolveHandoffModeLabel, resolveHarnessDisplayMeta } from "../utils/harness";
import { REASONING_LABELS, REASONING_OPTION_LABELS } from "../utils/reasoning";
import { formatContextWindowTag, type ModelOptionMeta } from "../utils/telemetry";
import { formatContextWindowTooltip } from "../utils/modelContext";
import { EngineBrandIcon, ModelBrandIcon, ProviderBrandIcon } from "./icons/ModelBrandIcon";
import { resolveEngineBrand, resolveModelBrand, resolveProviderBrand } from "./icons/brandResolve";
import { computeEngineBarLayout, computeModelPopoverLayout } from "../utils/modelPopoverLayout";

const RECENT_MODELS_KEY = "creaone:recent-composer-models:v1";
const MAX_RECENT_MODELS = 6;

interface RecentModelEntry {
  harnessId: HarnessId;
  modelSource: "default" | "native" | "creaone";
  providerId: string;
  modelId: string;
}

function readRecentModels(): RecentModelEntry[] {
  try {
    const raw = window.localStorage.getItem(RECENT_MODELS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, MAX_RECENT_MODELS) : [];
  } catch {
    return [];
  }
}

function writeRecentModel(entry: RecentModelEntry): void {
  try {
    const key = `${entry.harnessId}|${entry.modelSource}|${entry.providerId}|${entry.modelId}`;
    const prev = readRecentModels().filter(
      (item) => `${item.harnessId}|${item.modelSource}|${item.providerId}|${item.modelId}` !== key
    );
    window.localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify([entry, ...prev].slice(0, MAX_RECENT_MODELS)));
  } catch {
    // 忽略本地存储写入失败（隐私模式/配额已满）
  }
}

interface PopoverModelItem {
  key: string;
  label: string;
  modelId: string;
  subLabel?: string;
  connLabel?: string;
  ctxTag?: string;
  brand: ReturnType<typeof resolveModelBrand>;
  tooltip: string;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}

interface PopoverGroup {
  key: string;
  section: string;
  label: string;
  icon: React.ReactNode;
  items: PopoverModelItem[];
}

export interface ComposerModelPopoverProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  activeHarness: HarnessId;
  browsingHarnessId: HarnessId;
  setBrowsingHarnessId: (id: HarnessId) => void;
  harnessChoiceGroups: Array<{ key: string; label: string; items: HarnessInfo[] }>;
  harnesses: HarnessInfo[];
  browsingHarnessInfo: HarnessInfo;
  browsingHarnessMeta: { name: string; shortLabel: string };
  modelSearchQuery: string;
  setModelSearchQuery: (q: string) => void;
  modelOptions: ModelOptionMeta[];
  selectedModelMeta: ModelOptionMeta | null;
  selectedHarnessModelSource?: "default" | "native" | "creaone";
  selectedHarnessProviderId?: string;
  selectedHarnessModelId?: string;
  browsingExternalModels: HarnessInfo["models"];
  browsingSharedConnections: Array<{ connection: PublicAgentModelConnection; models: string[] }>;
  browsingOpenCodeSharedVersionBlocked: boolean;
  browsingOpenCodeSharedVersionError: string;
  supportedReasoningLevels: Exclude<ReasoningLevel, "auto">[];
  reasoningLevel: ReasoningLevel;
  setReasoningLevel: (level: ReasoningLevel) => void;
  isStreaming: boolean;
  switchingHarness: boolean;
  showMagpie: boolean;
  magpieModels?: MagpieModelItem[];
  sessionHandoffMap: Map<HarnessId, string>;
  selectEngineAndModel: (params: {
    targetHarnessId: HarnessId;
    modelId?: string;
    options?: SwitchSessionHarnessOptions;
    applyLocalModel: () => void;
  }) => void;
  setSelectedModelKey: (key: string) => void;
  setSelectedHarnessModelId: (
    harnessId: HarnessId,
    modelId: string,
    providerId: string,
    source: "default" | "native" | "creaone"
  ) => void;
  openSettings: (tab: SettingsTabType) => void;
  onClose: () => void;
  onReturnFocus?: () => void;
}

export const ComposerModelPopover: React.FC<ComposerModelPopoverProps> = ({
  open,
  anchorRef,
  activeHarness,
  browsingHarnessId,
  setBrowsingHarnessId,
  harnessChoiceGroups,
  harnesses,
  browsingHarnessInfo,
  browsingHarnessMeta,
  modelSearchQuery,
  setModelSearchQuery,
  modelOptions,
  selectedModelMeta,
  selectedHarnessModelSource,
  selectedHarnessProviderId,
  selectedHarnessModelId,
  browsingExternalModels,
  browsingSharedConnections,
  browsingOpenCodeSharedVersionBlocked,
  browsingOpenCodeSharedVersionError,
  supportedReasoningLevels,
  reasoningLevel,
  setReasoningLevel,
  isStreaming,
  switchingHarness,
  showMagpie,
  magpieModels,
  sessionHandoffMap,
  selectEngineAndModel,
  setSelectedModelKey,
  setSelectedHarnessModelId,
  openSettings,
  onClose,
  onReturnFocus,
}) => {
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const modelsListRef = useRef<HTMLDivElement | null>(null);
  const reasoningPillsRef = useRef<HTMLDivElement | null>(null);
  const [selectedGroupKey, setSelectedGroupKey] = useState<string>("recent");
  const [narrowStep, setNarrowStep] = useState<"groups" | "models">("groups");
  const [kbIndex, setKbIndex] = useState(0);
  const [hoveredDetail, setHoveredDetail] = useState<string>("");
  const [reasoningPreview, setReasoningPreview] = useState<ReasoningLevel>(reasoningLevel);
  const [specsByKey, setSpecsByKey] = useState<Record<string, UnifiedModelSpecItem>>({});

  useEffect(() => {
    if (open) setReasoningPreview(reasoningLevel);
  }, [open, reasoningLevel, browsingHarnessId, selectedHarnessModelId, selectedHarnessModelSource]);

  const effectiveReasoningPreview: ReasoningLevel =
    reasoningPreview === "auto" || supportedReasoningLevels.includes(reasoningPreview as Exclude<ReasoningLevel, "auto">)
      ? reasoningPreview
      : "auto";
  const reasoningPreviewDirty = effectiveReasoningPreview !== reasoningLevel;
  const reasoningIndicator = useSlidingIndicator(
    reasoningPillsRef,
    ".model-popover-reasoning-pill.active",
    [open, effectiveReasoningPreview, browsingHarnessId, activeHarness, supportedReasoningLevels.length],
  );
  // 弹层打开时非阻塞加载最新统一规格与价格，仅用于悬停详情，不占据主界面宽度。
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void apiClient.listModelSpecs().then((res) => {
      if (cancelled) return;
      const next: Record<string, UnifiedModelSpecItem> = {};
      for (const item of res.items) {
        next[`${item.identity.providerId}::${item.identity.modelId}`] = item;
      }
      setSpecsByKey(next);
    }).catch(() => {
      // 规格读取失败静默回落，不阻塞选择弹层
    });
    return () => { cancelled = true; };
  }, [open]);

  const costDisplay = useCostDisplay();
  const formatSpecTooltipLine = useCallback((providerId: string, modelId: string): string => {
    const spec = specsByKey[`${providerId}::${modelId}`];
    if (!spec) return "";
    const caps: string[] = [];
    if (spec.capabilities.reasoning.value?.supported) caps.push("推理");
    if (spec.capabilities.vision.support === "supported") caps.push("视觉");
    if (spec.capabilities.supportsTools.value === true) caps.push("工具");
    if (spec.capabilities.supportsStructuredOutput.value === true) caps.push("结构化输出");
    const priceTag = formatModelPriceTag(spec.pricing, costDisplay);
    return [
      caps.length ? `能力：${caps.join(" / ")}` : "",
      `价格：${priceTag.label}`,
    ].filter(Boolean).join(" · ");
  }, [specsByKey, costDisplay]);
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 580 : false
  );
  const [isCentered, setIsCentered] = useState<boolean>(false);
  const [isCompactHeight, setIsCompactHeight] = useState<boolean>(false);
  const [placement, setPlacement] = useState<"top" | "bottom" | "center">("top");
  const [popoverStyle, setPopoverStyle] = useState<React.CSSProperties>({
    visibility: "hidden",
  });

  // 构建扁平引擎清单
  const allHarnesses = useMemo(
    () => harnessChoiceGroups.flatMap((group) => group.items),
    [harnessChoiceGroups]
  );

  // 引擎栏自适应单行：按实际可用宽度测量并计算可见项，当前选中引擎始终可见，溢出收进「更多」菜单。
  const enginesBarRef = useRef<HTMLDivElement | null>(null);
  const engineLabelRef = useRef<HTMLSpanElement | null>(null);
  const engineMeasureRefs = useRef<Record<string, HTMLSpanElement | null>>({});
  const moreMeasureRef = useRef<HTMLSpanElement | null>(null);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const engineMenuRef = useRef<HTMLDivElement | null>(null);
  const [engineMetrics, setEngineMetrics] = useState<{
    availableWidth: number;
    widths: Record<string, number>;
    moreWidth: number;
  }>({ availableWidth: 0, widths: {}, moreWidth: 0 });
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [overflowIndex, setOverflowIndex] = useState(0);
  const [overflowStyle, setOverflowStyle] = useState<React.CSSProperties>({});

  const measureEngines = useCallback(() => {
    const bar = enginesBarRef.current;
    if (!bar) return;
    const readWidth = (el: HTMLElement | null): number => {
      if (!el) return 0;
      const rectWidth = el.getBoundingClientRect?.().width ?? 0;
      return Math.ceil(rectWidth > 0 ? rectWidth : el.offsetWidth ?? 0);
    };
    const barRectWidth = bar.getBoundingClientRect?.().width ?? 0;
    const barWidth = barRectWidth > 0 ? barRectWidth : bar.clientWidth;
    const labelWidth = readWidth(engineLabelRef.current);
    const widths: Record<string, number> = {};
    for (const h of allHarnesses) {
      const width = readWidth(engineMeasureRefs.current[h.id]);
      if (width > 0) widths[h.id] = width;
    }
    const moreWidth = readWidth(moreMeasureRef.current);
    const availableWidth = Math.floor(Math.max(0, barWidth - labelWidth - 6));
    setEngineMetrics((prev) => {
      const same =
        prev.availableWidth === availableWidth &&
        prev.moreWidth === moreWidth &&
        allHarnesses.every((h) => (prev.widths[h.id] ?? 0) === (widths[h.id] ?? 0));
      if (same) return prev;
      return {
        availableWidth,
        widths,
        moreWidth,
      };
    });
  }, [allHarnesses]);

  useLayoutEffect(() => {
    if (!open) return;
    measureEngines();
    const raf = window.requestAnimationFrame(measureEngines);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measureEngines) : null;
    if (enginesBarRef.current) observer?.observe(enginesBarRef.current);
    window.addEventListener("resize", measureEngines);
    window.visualViewport?.addEventListener("resize", measureEngines);
    return () => {
      window.cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener("resize", measureEngines);
      window.visualViewport?.removeEventListener("resize", measureEngines);
    };
  }, [open, measureEngines]);

  const engineWidthsReady = Boolean(
    engineMetrics.availableWidth > 0 &&
    engineMetrics.moreWidth > 0 &&
    allHarnesses.every((h) => (engineMetrics.widths[h.id] ?? 0) > 0)
  );
  const engineLayout = useMemo(
    () =>
      engineWidthsReady
        ? computeEngineBarLayout({
            availableWidth: engineMetrics.availableWidth,
            items: allHarnesses.map((h) => ({ id: h.id, width: engineMetrics.widths[h.id] ?? 0 })),
            selectedId: allHarnesses.some((h) => h.id === browsingHarnessId) ? browsingHarnessId : undefined,
            moreWidth: engineMetrics.moreWidth,
          })
        : {
            visibleIds: allHarnesses.map((h) => h.id),
            overflowIds: [] as string[],
            showMore: false,
          },
    [allHarnesses, browsingHarnessId, engineMetrics, engineWidthsReady]
  );
  const visibleHarnesses = useMemo(
    () => allHarnesses.filter((h) => engineLayout.visibleIds.includes(h.id)),
    [allHarnesses, engineLayout.visibleIds]
  );
  const overflowHarnesses = useMemo(
    () => allHarnesses.filter((h) => engineLayout.overflowIds.includes(h.id)),
    [allHarnesses, engineLayout.overflowIds]
  );

  const selectBrowsingEngine = useCallback(
    (id: HarnessId) => {
      setBrowsingHarnessId(id);
      setKbIndex(0);
    },
    [setBrowsingHarnessId]
  );

  const closeOverflowMenu = useCallback((restoreFocus: boolean, focusEngineId?: HarnessId) => {
    setOverflowOpen(false);
    if (focusEngineId) {
      window.requestAnimationFrame(() => {
        const pill = enginesBarRef.current?.querySelector<HTMLElement>(
          `[data-engine-pill-id="${focusEngineId}"]`
        );
        if (pill) pill.focus();
        else moreTriggerRef.current?.focus();
      });
      return;
    }
    if (restoreFocus) {
      window.requestAnimationFrame(() => moreTriggerRef.current?.focus());
    }
  }, []);

  const openOverflowMenu = useCallback(
    (startIndex?: number) => {
      if (overflowHarnesses.length === 0) return;
      const selectedIndex = overflowHarnesses.findIndex((h) => h.id === browsingHarnessId);
      setOverflowIndex(
        startIndex !== undefined
          ? Math.max(0, Math.min(startIndex, overflowHarnesses.length - 1))
          : selectedIndex >= 0
            ? selectedIndex
            : 0
      );
      setOverflowOpen(true);
    },
    [browsingHarnessId, overflowHarnesses]
  );

  const updateOverflowPosition = useCallback(() => {
    const trigger = moreTriggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(240, Math.max(180, window.innerWidth - 16));
    const estimatedHeight = Math.min(320, Math.max(1, overflowHarnesses.length) * 30 + 10);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const openUp = rect.bottom + 6 + estimatedHeight > window.innerHeight - 8 && rect.top - 6 - estimatedHeight >= 8;
    const top = openUp
      ? Math.max(8, rect.top - 6 - estimatedHeight)
      : Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 8 - estimatedHeight));
    setOverflowStyle({ left, top, width });
  }, [overflowHarnesses.length]);

  useLayoutEffect(() => {
    if (!overflowOpen) return;
    updateOverflowPosition();
    window.addEventListener("resize", updateOverflowPosition);
    window.addEventListener("scroll", updateOverflowPosition, true);
    return () => {
      window.removeEventListener("resize", updateOverflowPosition);
      window.removeEventListener("scroll", updateOverflowPosition, true);
    };
  }, [overflowOpen, updateOverflowPosition]);

  useEffect(() => {
    if (!overflowOpen) return;
    const current = Math.max(0, Math.min(overflowIndex, overflowHarnesses.length - 1));
    const item = engineMenuRef.current?.querySelector<HTMLElement>(`[data-engine-menu-idx="${current}"]`);
    item?.focus();
  }, [overflowOpen, overflowIndex, overflowHarnesses.length]);

  useEffect(() => {
    if (overflowOpen && !engineLayout.showMore) setOverflowOpen(false);
  }, [overflowOpen, engineLayout.showMore]);

  useEffect(() => {
    if (!open) setOverflowOpen(false);
  }, [open]);

  useEffect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (engineMenuRef.current?.contains(target) || moreTriggerRef.current?.contains(target))) return;
      setOverflowOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [overflowOpen]);

  const handleMoreTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Escape" && overflowOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeOverflowMenu(true);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      if (overflowOpen) closeOverflowMenu(true);
      else openOverflowMenu();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      openOverflowMenu(overflowHarnesses.length - 1);
    }
  };

  const handleEngineMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const length = overflowHarnesses.length;
    if (!length) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeOverflowMenu(true);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      setOverflowIndex((overflowIndex + 1) % length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      setOverflowIndex((overflowIndex - 1 + length) % length);
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      setOverflowIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      setOverflowIndex(length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      const target = overflowHarnesses[Math.max(0, Math.min(overflowIndex, length - 1))];
      if (target) {
        selectBrowsingEngine(target.id);
        closeOverflowMenu(false, target.id);
      }
    } else if (event.key === "Tab") {
      closeOverflowMenu(true);
    }
  };

  const engineStatusText = (h: HarnessInfo): string =>
    h.available ? (h.authenticated ? "已连接" : "未认证") : "不可用";
  const enginePillLabel = (h: HarnessInfo): string =>
    h.id === "creaone-native" ? "内置" : resolveHarnessDisplayMeta(h.id, harnesses).shortLabel;
  const enginePillTitle = (h: HarnessInfo): string =>
    `${h.name}${h.id === activeHarness ? "（当前会话）" : ""} · ${engineStatusText(h)}${h.compatibilityNotice ? ` · ${h.compatibilityNotice}` : ""}`;

  // 动态定位：基于纯函数约束在视口内，矮窗自动切换为居中弹层并按真实可用高度限制尺寸
  const updatePosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const anchorRect = anchor.getBoundingClientRect();
    const layout = computeModelPopoverLayout({
      anchorRect,
      viewportWidth: window.visualViewport?.width ?? window.innerWidth,
      viewportHeight: window.visualViewport?.height ?? window.innerHeight,
    });
    setIsNarrow(layout.isNarrow);
    setIsCentered(layout.isCentered);
    setIsCompactHeight(layout.isCompactHeight);
    setPlacement(layout.isCentered ? "center" : layout.top >= anchorRect.bottom - 2 ? "bottom" : "top");
    setPopoverStyle({
      visibility: "visible",
      left: layout.left,
      top: layout.top,
      bottom: "auto",
      width: layout.width,
      height: layout.height,
    });
  }, [anchorRef]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.visualViewport?.addEventListener("resize", updatePosition);
    window.visualViewport?.addEventListener("scroll", updatePosition);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      window.visualViewport?.removeEventListener("resize", updatePosition);
      window.visualViewport?.removeEventListener("scroll", updatePosition);
    };
  }, [open, updatePosition]);

  // 打开时定位到当前选中模型所在分组并聚焦搜索框；在弹窗内切换浏览引擎时不抢夺当前焦点。
  const prevOpenRef = useRef(false);
  const magpieModelMap = useMemo(
    () => new Map((magpieModels ?? []).map((item) => [item.id, item])),
    [magpieModels]
  );
  const isMagpieConnection = useCallback((conn: PublicAgentModelConnection): boolean => {
    if (conn.providerId === "magpie-router") return true;
    const text = `${conn.id} ${conn.name} ${conn.providerName} ${conn.baseUrl}`.toLowerCase();
    return text.includes("magpie") || text.includes("127.0.0.1:3425") || text.includes("localhost:3425");
  }, []);
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) return;
    if (browsingHarnessId === "creaone-native") {
      setSelectedGroupKey(selectedModelMeta ? `prov:${selectedModelMeta.providerId}` : "recent");
    } else if (
      activeHarness === browsingHarnessId &&
      selectedHarnessModelSource === "creaone" &&
      selectedHarnessProviderId
    ) {
      setSelectedGroupKey(`shared:${selectedHarnessProviderId}`);
    } else if (!browsingHarnessInfo.authenticated && browsingSharedConnections.length > 0) {
      // 未原生登录但已接入 CreaOne 共享连接（如 Magpie）时，默认直接定位到首个共享连接分组。
      setSelectedGroupKey(`shared:${browsingSharedConnections[0].connection.id}`);
    } else {
      setSelectedGroupKey(`native:${browsingHarnessId}`);
    }
    setNarrowStep("groups");
    setKbIndex(0);
    setHoveredDetail("");
    if (!justOpened) return;
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [
    open,
    activeHarness,
    browsingHarnessId,
    browsingHarnessInfo.authenticated,
    browsingSharedConnections,
    selectedModelMeta,
    selectedHarnessModelSource,
    selectedHarnessProviderId,
  ]);

  // 构建左侧分组与右侧模型（严格使用复合 ID，绝不合并同名模型）
  const groups = useMemo<PopoverGroup[]>(() => {
    if (browsingHarnessId === "creaone-native") {
      const optionByKey = new Map(modelOptions.map((opt) => [opt.key, opt]));
      const byProvider = new Map<string, { name: string; isMagpie: boolean; items: ModelOptionMeta[] }>();
      for (const opt of modelOptions) {
        const cur = byProvider.get(opt.providerId);
        if (cur) {
          cur.items.push(opt);
        } else {
          byProvider.set(opt.providerId, {
            name: opt.providerName,
            isMagpie: opt.isMagpieProvider,
            items: [opt],
          });
        }
      }

      const toNativeItem = (opt: ModelOptionMeta, includeConn: boolean): PopoverModelItem => {
        const provBrand = resolveProviderBrand({
          id: opt.providerId,
          name: opt.providerName,
          isMagpie: opt.isMagpieProvider,
        });
        const mBrand = resolveModelBrand(opt.modelId, provBrand);
        const active = activeHarness === "creaone-native" && selectedModelMeta?.key === opt.key;
        const tooltip = [
          `${opt.providerName}${opt.isRoutingGroup ? " · Magpie 路由组" : ""}`,
          formatContextWindowTooltip(opt.contextResolution, { offlineEstimated: opt.offlineEstimated }),
          formatSpecTooltipLine(opt.providerId, opt.modelId),
        ].filter(Boolean).join("\n");
        return {
          key: opt.key,
          label: opt.displayName || opt.modelId,
          modelId: opt.modelId,
          connLabel: includeConn ? opt.providerName : undefined,
          ctxTag: opt.contextWindowTag,
          brand: mBrand,
          tooltip,
          selected: active,
          disabled: activeHarness !== "creaone-native" && (isStreaming || switchingHarness),
          onSelect: () => {
            writeRecentModel({
              harnessId: "creaone-native",
              modelSource: "creaone",
              providerId: opt.providerId,
              modelId: opt.modelId,
            });
            selectEngineAndModel({
              targetHarnessId: "creaone-native",
              modelId: opt.modelId,
              options: { providerId: opt.providerId, nativeModelKey: opt.key },
              applyLocalModel: () => setSelectedModelKey(opt.key),
            });
          },
        };
      };

      const result: PopoverGroup[] = [];
      const recents = readRecentModels()
        .filter((r) => r.harnessId === "creaone-native")
        .map((r) => optionByKey.get(`${r.providerId}::${r.modelId}`))
        .filter((item): item is ModelOptionMeta => Boolean(item));
      if (recents.length > 0) {
        result.push({
          key: "recent",
          section: "",
          label: "最近使用",
          icon: <ModelBrandIcon brand="generic" size={14} />,
          items: recents.map((opt) => toNativeItem(opt, true)),
        });
      }

      const regularGroups: PopoverGroup[] = [];
      const magpieGroups: PopoverGroup[] = [];
      const customGroups: PopoverGroup[] = [];
      for (const [providerId, meta] of byProvider.entries()) {
        const provBrand = resolveProviderBrand({
          id: providerId,
          name: meta.name,
          isMagpie: meta.isMagpie,
        });
        const g: PopoverGroup = {
          key: `prov:${providerId}`,
          section: meta.isMagpie
            ? "本地路由连接"
            : provBrand === "gateway"
              ? "自定义连接"
              : "CreaOne 模型连接",
          label: meta.name,
          icon: (
            <ProviderBrandIcon
              provider={{ id: providerId, name: meta.name, isMagpie: meta.isMagpie }}
              size={14}
            />
          ),
          items: meta.items.map((opt) => toNativeItem(opt, false)),
        };
        if (meta.isMagpie) magpieGroups.push(g);
        else if (provBrand === "gateway") customGroups.push(g);
        else regularGroups.push(g);
      }
      result.push(...regularGroups, ...magpieGroups, ...customGroups);
      return result;
    }

    // 外部引擎：显式分节「原生 Agent 模型」与「CreaOne 模型连接」
    const externalGroups: PopoverGroup[] = [];
    const nativeItems: PopoverModelItem[] = [
      {
        key: `default:${browsingHarnessId}`,
        label: "跟随 Agent 默认",
        modelId: "",
        subLabel: `由 ${browsingHarnessMeta.shortLabel} 原生配置决定`,
        brand: resolveEngineBrand(browsingHarnessId),
        tooltip: `跟随 ${browsingHarnessMeta.shortLabel} 原生默认配置，下一轮自动使用最新模型`,
        selected: activeHarness === browsingHarnessId && selectedHarnessModelSource === "default",
        disabled: isStreaming || switchingHarness,
        onSelect: () => {
          const targetId = browsingHarnessId;
          selectEngineAndModel({
            targetHarnessId: targetId,
            options: { modelSource: "default" },
            applyLocalModel: () => setSelectedHarnessModelId(targetId, "", "", "default"),
          });
        },
      },
      ...(browsingExternalModels ?? []).map((opt): PopoverModelItem => {
        const active =
          activeHarness === browsingHarnessId &&
          selectedHarnessModelSource === "native" &&
          selectedHarnessModelId === opt.id;
        return {
          key: `native:${browsingHarnessId}:${opt.id}`,
          label: opt.label || opt.id,
          modelId: opt.id,
          ctxTag:
            typeof opt.contextWindow === "number" && opt.contextWindow > 0
              ? formatContextWindowTag(opt.contextWindow)
              : undefined,
          brand: resolveModelBrand(opt.id, resolveEngineBrand(browsingHarnessId)),
          tooltip: `${browsingHarnessMeta.name} 原生模型 · ${opt.id}`,
          selected: active,
          disabled: browsingHarnessId !== activeHarness && (isStreaming || switchingHarness),
          onSelect: () => {
            const targetId = browsingHarnessId;
            selectEngineAndModel({
              targetHarnessId: targetId,
              modelId: opt.id,
              options: { modelSource: "native" },
              applyLocalModel: () => setSelectedHarnessModelId(targetId, opt.id, "", "native"),
            });
          },
        };
      }),
    ];

    externalGroups.push({
      key: `native:${browsingHarnessId}`,
      section: "原生 Agent 模型",
      label: `${browsingHarnessMeta.shortLabel} 原生`,
      icon: <EngineBrandIcon harnessId={browsingHarnessId} size={14} />,
      items: nativeItems,
    });

    for (const { connection, models: connectionModels } of browsingSharedConnections) {
      const hiddenSet = new Set(connection.hiddenModels ?? []);
      const visibleModelIds = connectionModels.filter((modelId) => {
        const isSelected =
          activeHarness === browsingHarnessId &&
          selectedHarnessModelSource === "creaone" &&
          selectedHarnessProviderId === connection.id &&
          selectedHarnessModelId === modelId;
        return isSelected || !hiddenSet.has(modelId);
      });
      if (visibleModelIds.length === 0) continue;
      const isMagpie = isMagpieConnection(connection);
      const connLabel = connection.automatic ? connection.providerName : connection.name;
      const provBrandInput = {
        id: connection.providerId || connection.id,
        name: `${connection.name} ${connection.providerName}`,
        baseUrl: connection.baseUrl,
        isMagpie,
      };
      const provBrand = resolveProviderBrand(provBrandInput);
      externalGroups.push({
        key: `shared:${connection.id}`,
        section: isMagpie ? "本地路由连接" : "CreaOne 模型连接",
        label: connLabel,
        icon: <ProviderBrandIcon provider={provBrandInput} size={14} />,
        items: visibleModelIds.map((modelId): PopoverModelItem => {
          const active =
            activeHarness === browsingHarnessId &&
            selectedHarnessModelSource === "creaone" &&
            selectedHarnessProviderId === connection.id &&
            selectedHarnessModelId === modelId;
          const bridgeNote =
            connection.upstreamProtocol && connection.upstreamProtocol !== connection.protocol
              ? "协议自动转换"
              : "直连";
          const magpieItem = isMagpie ? magpieModelMap.get(modelId) : undefined;
          const isRoutingGroup = Boolean(
            isMagpie && (magpieItem?.isRoutingGroup || modelId.startsWith("group/") || modelId.startsWith("auto/"))
          );
          const displayLabel = magpieItem?.displayName || modelId;
          return {
            key: `shared:${connection.id}:${modelId}`,
            label: displayLabel,
            modelId,
            brand: resolveModelBrand(modelId, provBrand),
            tooltip: [
              isMagpie
                ? `Magpie 本地路由：${connLabel}${isRoutingGroup ? " · 路由组" : ""}（保留原生配置，免 API Key）`
                : `CreaOne 共享连接：${connLabel}（${connection.providerName} · ${bridgeNote}）`,
              formatSpecTooltipLine(connection.providerId, modelId),
            ].filter(Boolean).join("\n"),
            selected: active,
            disabled:
              browsingOpenCodeSharedVersionBlocked ||
              (browsingHarnessId !== activeHarness && (isStreaming || switchingHarness)),
            onSelect: () => {
              if (browsingOpenCodeSharedVersionBlocked) return;
              const targetId = browsingHarnessId;
              selectEngineAndModel({
                targetHarnessId: targetId,
                modelId,
                options: { providerId: connection.id, modelSource: "creaone" },
                applyLocalModel: () => setSelectedHarnessModelId(targetId, modelId, connection.id, "creaone"),
              });
            },
          };
        }),
      });
    }

    return externalGroups;
  }, [
    browsingHarnessId,
    modelOptions,
    activeHarness,
    selectedModelMeta,
    isStreaming,
    switchingHarness,
    selectEngineAndModel,
    setSelectedModelKey,
    browsingHarnessMeta,
    selectedHarnessModelSource,
    selectedHarnessProviderId,
    selectedHarnessModelId,
    browsingExternalModels,
    browsingSharedConnections,
    browsingOpenCodeSharedVersionBlocked,
    setSelectedHarnessModelId,
    isMagpieConnection,
    magpieModelMap,
    formatSpecTooltipLine,
  ]);

  const query = modelSearchQuery.trim().toLowerCase();
  const visibleItems = useMemo<PopoverModelItem[]>(() => {
    if (query) {
      const seen = new Set<string>();
      const out: PopoverModelItem[] = [];
      for (const grp of groups) {
        if (grp.key === "recent") continue;
        for (const item of grp.items) {
          if (seen.has(item.key)) continue;
          const match =
            item.label.toLowerCase().includes(query) ||
            item.modelId.toLowerCase().includes(query) ||
            grp.label.toLowerCase().includes(query) ||
            item.tooltip.toLowerCase().includes(query);
          if (match) {
            seen.add(item.key);
            out.push({ ...item, connLabel: grp.label });
          }
        }
      }
      return out;
    }
    const current = groups.find((g) => g.key === selectedGroupKey) ?? groups[0];
    return current?.items ?? [];
  }, [groups, query, selectedGroupKey]);

  const activeGroup = groups.find((g) => g.key === selectedGroupKey) ?? groups[0];

  // 打开或切换分组时自动滚动到已选模型
  useEffect(() => {
    if (!open) return;
    const el = modelsListRef.current?.querySelector<HTMLElement>(".slim-mp-model-row.active");
    el?.scrollIntoView({ block: "nearest" });
  }, [open, selectedGroupKey, browsingHarnessId]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && overflowOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeOverflowMenu(true);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      onReturnFocus?.();
      return;
    }
    if (event.nativeEvent.isComposing) return;
    if (!visibleItems.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = (kbIndex + 1) % visibleItems.length;
      setKbIndex(next);
      const target = modelsListRef.current?.querySelector<HTMLElement>(`[data-kb-idx="${next}"]`);
      target?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = (kbIndex - 1 + visibleItems.length) % visibleItems.length;
      setKbIndex(next);
      const target = modelsListRef.current?.querySelector<HTMLElement>(`[data-kb-idx="${next}"]`);
      target?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && event.target === searchInputRef.current) {
      const target = visibleItems[kbIndex];
      if (target && !target.disabled) {
        event.preventDefault();
        target.onSelect();
      }
    }
  };

  const presence = useAnimatedPresence(open, 115);
  if (!presence.mounted) return null;

  let lastSection = "";
  const hasBrowsingSharedModels =
    browsingHarnessId !== "creaone-native" &&
    groups.some((grp) => grp.key.startsWith("shared:") && grp.items.length > 0);
  const canBrowseModels =
    browsingHarnessInfo.available &&
    browsingHarnessInfo.capabilities?.writesBypassApproval !== true &&
    (browsingHarnessInfo.authenticated || hasBrowsingSharedModels);
  const handoffMode = sessionHandoffMap.get(browsingHarnessId) ?? "none";

  return (
    <>
      {createPortal(
    <div
      className={`slim-mp-popover${isNarrow ? " is-narrow" : ""}${isCentered ? " is-centered" : ""}${isCompactHeight ? " is-compact-height" : ""}`}
      data-composer-model-popover="true"
      data-narrow-step={narrowStep}
      data-centered={isCentered ? "true" : "false"}
      data-placement={placement}
      {...presence.props}
      style={popoverStyle}
      role="dialog"
      aria-label="选择 Agent 引擎与模型"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={handleKeyDown}
    >
      {/* 顶部：独立引擎切换栏 + 搜索框 */}
      <div className="slim-mp-top">
        <div className="slim-mp-engines" ref={enginesBarRef} data-testid="dual-em-left" role="group" aria-label="执行引擎">
          <span className="slim-mp-engine-label" ref={engineLabelRef}>引擎</span>
          {visibleHarnesses.map((h) => {
            const dotCls = h.available ? (h.authenticated ? "ready" : "unauth") : "offline";
            const isBrowsing = h.id === browsingHarnessId;
            return (
              <button
                key={h.id}
                type="button"
                data-engine-pill-id={h.id}
                className={`slim-mp-engine-pill${isBrowsing ? " active" : ""}`}
                aria-pressed={isBrowsing}
                onClick={() => {
                  selectBrowsingEngine(h.id);
                  if (overflowOpen) closeOverflowMenu(false);
                }}
                title={enginePillTitle(h)}
              >
                <span className={`harness-dot ${dotCls}`} />
                <EngineBrandIcon harnessId={h.id} size={13} />
                <span>{enginePillLabel(h)}</span>
              </button>
            );
          })}
          {engineLayout.showMore && (
            <button
              ref={moreTriggerRef}
              type="button"
              className={`slim-mp-engine-pill slim-mp-engine-more${overflowOpen ? " is-open" : ""}`}
              aria-haspopup="menu"
              aria-expanded={overflowOpen}
              aria-label={`更多执行引擎（${overflowHarnesses.length}）`}
              title={`更多引擎（${overflowHarnesses.length}）`}
              onClick={() => {
                if (overflowOpen) closeOverflowMenu(true);
                else openOverflowMenu();
              }}
              onKeyDown={handleMoreTriggerKeyDown}
            >
              <span>更多</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="slim-mp-engine-measure" aria-hidden="true">
          {allHarnesses.map((h) => {
            const dotCls = h.available ? (h.authenticated ? "ready" : "unauth") : "offline";
            return (
              <span
                key={h.id}
                ref={(node) => {
                  engineMeasureRefs.current[h.id] = node;
                }}
                className={`slim-mp-engine-pill${h.id === browsingHarnessId ? " active" : ""}`}
              >
                <span className={`harness-dot ${dotCls}`} />
                <EngineBrandIcon harnessId={h.id} size={13} />
                <span>{enginePillLabel(h)}</span>
              </span>
            );
          })}
          <span ref={moreMeasureRef} className="slim-mp-engine-pill slim-mp-engine-more">
            <span>更多</span>
            <ChevronDown size={12} aria-hidden="true" />
          </span>
        </div>

        <div className="slim-mp-search-wrap">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            className="slim-mp-search"
            value={modelSearchQuery}
            onChange={(e) => {
              setModelSearchQuery(e.target.value);
              setKbIndex(0);
              if (e.target.value.trim()) setNarrowStep("models");
            }}
            placeholder={
              browsingHarnessId !== "creaone-native"
                ? `搜索 ${browsingHarnessMeta.shortLabel} 或 CreaOne 连接模型…`
                : "搜索模型名、供应商或连接名…"
            }
          />
        </div>
      </div>

      {browsingHarnessInfo.compatibilityNotice && (
        <div
          role="status"
          style={{
            margin: "0 12px 6px",
            padding: "6px 8px",
            borderRadius: 6,
            background: "var(--bg-subtle, rgba(148, 163, 184, 0.12))",
            color: "var(--text-secondary)",
            fontSize: "var(--ui-font-xs, 12px)",
            lineHeight: 1.5,
          }}
        >
          {browsingHarnessInfo.compatibilityNotice}
        </div>
      )}

      {/* 主体：左分组 + 右单行模型列表 */}
      {!canBrowseModels ? (
        <div className="model-popover-empty" style={{ flex: 1, justifyContent: "center" }}>
          <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.6 }}>
            {browsingHarnessInfo.reason || `尚未检测到可用的 ${browsingHarnessMeta.shortLabel}，请前往设置安装并完成认证。`}
          </div>
          <button
            type="button"
            className="btn btn-accent"
            style={{ padding: "5px 10px", fontSize: "var(--ui-font-sm)" }}
            onClick={() => {
              onClose();
              openSettings("harnesses");
            }}
          >
            前往设置 → Agent 引擎
          </button>
        </div>
      ) : browsingHarnessId === "creaone-native" && modelOptions.length === 0 ? (
        <div className="model-popover-empty" style={{ flex: 1, justifyContent: "center" }}>
          <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)" }}>
            {showMagpie ? "尚未配置可用模型或 Magpie 本地路由。" : "尚未配置可用模型。"}
          </div>
          <button
            type="button"
            className="btn btn-accent"
            style={{ padding: "5px 10px", fontSize: "var(--ui-font-sm)" }}
            onClick={() => {
              onClose();
              openSettings("models");
            }}
          >
            前往设置 → 模型服务
          </button>
        </div>
      ) : (
        <div className="slim-mp-body">
          <div className="slim-mp-groups" role="listbox" aria-label="模型分组">
            {groups.map((grp) => {
              const showSection = grp.section && grp.section !== lastSection;
              if (grp.section) lastSection = grp.section;
              const active = !query && grp.key === activeGroup?.key;
              return (
                <React.Fragment key={grp.key}>
                  {showSection && <div className="slim-mp-sec-label">{grp.section}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`slim-mp-group-item${active ? " active" : ""}`}
                    onClick={() => {
                      setSelectedGroupKey(grp.key);
                      setModelSearchQuery("");
                      setKbIndex(0);
                      setNarrowStep("models");
                    }}
                  >
                    {grp.icon}
                    <span className="slim-mp-group-name">{grp.label}</span>
                    <span className="slim-mp-group-cnt">{grp.items.length}</span>
                  </button>
                </React.Fragment>
              );
            })}
          </div>

          <div className="slim-mp-models-pane">
            {isNarrow && (
              <div className="slim-mp-back-bar">
                <button
                  type="button"
                  className="btn btn-subtle"
                  style={{ height: 24, padding: "0 6px", fontSize: "var(--ui-font-xs)" }}
                  onClick={() => setNarrowStep("groups")}
                >
                  <ChevronLeft size={13} /> 分组
                </button>
                <span>{query ? "搜索结果" : activeGroup?.label}</span>
              </div>
            )}

            {browsingOpenCodeSharedVersionBlocked && browsingOpenCodeSharedVersionError && (
              <div className="slim-mp-notice">{browsingOpenCodeSharedVersionError}</div>
            )}
            {browsingHarnessId !== "creaone-native" &&
              browsingHarnessInfo.available &&
              !browsingHarnessInfo.authenticated &&
              hasBrowsingSharedModels && (
                <div className="slim-mp-notice">
                  尚未登录 {browsingHarnessMeta.shortLabel} 原生账号，可直接使用下方 CreaOne 共享连接 / Magpie 模型（不覆盖原生配置）。
                </div>
              )}

            <div className="slim-mp-models" ref={modelsListRef} role="listbox" aria-label="模型列表">
              {visibleItems.length === 0 ? (
                <div className="model-popover-empty">
                  <span style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>
                    未匹配到相关模型，请尝试其他关键词。
                  </span>
                </div>
              ) : (
                visibleItems.map((item, idx) => (
                  <button
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={item.selected}
                    data-kb-idx={idx}
                    disabled={item.disabled}
                    className={`slim-mp-model-row${item.selected ? " active" : ""}${idx === kbIndex ? " kb-focus" : ""}`}
                    title={item.tooltip}
                    onMouseEnter={() => {
                      setKbIndex(idx);
                      setHoveredDetail(item.tooltip.replace(/\n/g, " · "));
                    }}
                    onClick={item.onSelect}
                  >
                    <span className="slim-mp-model-main">
                      <ModelBrandIcon brand={item.brand} size={15} />
                      <span className="slim-mp-model-name">{item.label}</span>
                    </span>
                    <span className="slim-mp-model-meta">
                      {item.connLabel && <span className="slim-mp-model-conn">{item.connLabel}</span>}
                      {item.ctxTag && <span>{item.ctxTag}</span>}
                      <span className="slim-mp-check">{item.selected ? "✓" : ""}</span>
                    </span>
                  </button>
                ))
              )}
            </div>

            <div className="slim-mp-detail">
              {hoveredDetail || "悬停模型可查看实际连接、协议与上下文来源"}
            </div>
          </div>
        </div>
      )}

      {/* 底部：仅显示当前激活模型真实支持的推理强度档位 */}
      <div className="slim-mp-foot">
        {browsingHarnessId === activeHarness && supportedReasoningLevels.length > 0 ? (
          <div className="model-popover-reasoning" role="group" aria-label="推理强度">
            <span className="model-popover-reasoning-label">推理强度</span>
            <div ref={reasoningPillsRef} className="model-popover-reasoning-pills crea-sliding-tabs" onKeyDown={focusAdjacentButton}>
              <span
                className={`crea-sliding-indicator${reasoningIndicator.ready ? " is-ready" : ""}${!reasoningIndicator.visible ? " is-hidden" : ""}`}
                aria-hidden="true"
                style={{
                  "--indicator-x": `${reasoningIndicator.left}px`,
                  "--indicator-w": `${reasoningIndicator.width}px`,
                } as React.CSSProperties}
              />
              {(["auto", ...supportedReasoningLevels] as ReasoningLevel[]).map((level) => {
                const active = effectiveReasoningPreview === level;
                return (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={active}
                    aria-label={REASONING_LABELS[level] + "，预览"}
                    className={`model-popover-reasoning-pill ${active ? "active" : ""}`}
                    title={REASONING_OPTION_LABELS[level]}
                    onClick={() => setReasoningPreview(level)}
                  >
                    {REASONING_LABELS[level]}
                  </button>
                );
              })}
            </div>
            {reasoningPreviewDirty && (
              <span className="reasoning-preview-note">预览中 · 未应用</span>
            )}
          </div>
        ) : browsingHarnessId !== activeHarness ? (
          <span className="dual-em-foot-note handoff">
            ⇄ 切换将{resolveHandoffModeLabel(handoffMode).label}
          </span>
        ) : (
          <span className="slim-mp-effort-na">当前模型不支持调整推理强度</span>
        )}

        <button
          type="button"
          className="model-manage-link"
          onClick={() => {
            onClose();
            openSettings(browsingHarnessId === "creaone-native" ? "models" : "harnesses");
          }}
        >
          管理模型 ›
        </button>
      </div>
      {reasoningPreviewDirty && (
        <div className="reasoning-apply-bar" role="status">
          <span>将推理强度设为「{REASONING_LABELS[effectiveReasoningPreview]}」，应用到下一轮</span>
          <button type="button" className="btn btn-subtle" onClick={() => setReasoningPreview(reasoningLevel)}>取消</button>
          <button
            type="button"
            className="btn btn-accent"
            onClick={() => {
              setReasoningLevel(effectiveReasoningPreview);
              setReasoningPreview(effectiveReasoningPreview);
            }}
          >应用</button>
        </div>
      )}
    </div>,
        document.body
      )}
      {overflowOpen &&
        createPortal(
          <div
            ref={engineMenuRef}
            className="slim-mp-engine-menu"
            data-composer-model-popover="true"
            role="menu"
            aria-label="更多执行引擎"
            style={overflowStyle}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={handleEngineMenuKeyDown}
          >
            {overflowHarnesses.map((h, idx) => {
              const dotCls = h.available ? (h.authenticated ? "ready" : "unauth") : "offline";
              const isBrowsing = h.id === browsingHarnessId;
              return (
                <button
                  key={h.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isBrowsing}
                  data-engine-menu-idx={idx}
                  data-engine-menu-id={h.id}
                  className={`slim-mp-engine-menu-item${isBrowsing ? " active" : ""}`}
                  title={enginePillTitle(h)}
                  onMouseEnter={() => setOverflowIndex(idx)}
                  onClick={(e) => {
                    e.stopPropagation();
                    selectBrowsingEngine(h.id);
                    closeOverflowMenu(false, h.id);
                  }}
                >
                  <span className={`harness-dot ${dotCls}`} />
                  <EngineBrandIcon harnessId={h.id} size={13} />
                  <span className="slim-mp-engine-menu-name">{enginePillLabel(h)}</span>
                  <span className="slim-mp-engine-menu-status">{engineStatusText(h)}</span>
                  {isBrowsing && <span className="slim-mp-engine-menu-check">✓</span>}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
};
