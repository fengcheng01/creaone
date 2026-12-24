import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PROMPT_POLISH_MAX_ATTACHMENT_NAME_LENGTH,
  PROMPT_POLISH_MAX_ATTACHMENTS,
  PROMPT_POLISH_MAX_DRAFT_CHARS,
  PROMPT_POLISH_MAX_FILES,
  PROMPT_POLISH_MAX_PREV_USER_CHARS,
  detectObviousDraftCredentials,
  extractDraftFileMentions,
  sanitizePreviousAssistantText,
  validatePolishedOutput,
} from "../../../common/prompt-polish.ts";
import { ApiError, apiClient } from "../api/client.ts";
import type {
  ChatEntry,
  DraftAttachment,
  HarnessId,
  PromptPolishConfirmedFallback,
  PromptPolishFallbackCandidate,
  PromptPolishRequest,
  ToolGroupId,
} from "../types/contract.ts";
import { draftKeyForSession, type ComposerReplyQuote } from "../utils/composerDraft.ts";

/** 润色按钮与输入舱的有限状态机状态 */
export type PolishMode =
  | "rest"
  | "ready"
  | "confirm_fallback"
  | "confirm_replace"
  | "busy"
  | "undo"
  | "same"
  | "error";

/** 语义边界存在扩大风险时的待确认替换预览 */
export interface PolishPendingReplace {
  originalDraft: string;
  candidateText: string;
  reason: string;
}

/** 发起润色请求瞬间冻结的上下文快照（用于过期响应丢弃与并发保护） */
export interface PolishSnapshot {
  requestId: string;
  sessionId: string | null;
  workspaceId: string | null;
  draftKey: string;
  draftVersion: number;
  originalDraft: string;
  harnessId: string;
  modelKey: string;
  attachmentsHash: string;
  quotesHash: string;
  skillId: string | null;
  toolGroupsHash: string;
}

/** 撤销态内存记录（绝不持久化到 localStorage 或磁盘） */
export interface PolishUndoEntry {
  draftKey: string;
  sessionId: string | null;
  originalDraft: string;
  polishedDraft: string;
  harnessId: string;
  modelKey: string;
  attachmentsHash: string;
  quotesHash: string;
  skillId: string | null;
  toolGroupsHash: string;
}

export interface UseComposerPolishOptions {
  sessionId: string | null;
  workspaceId: string | null;
  activeHarness: HarnessId;
  /** 内置引擎选中的供应商与模型 */
  nativeProviderId?: string;
  nativeModelId?: string;
  /** 外部引擎选中的模型参数 */
  externalProviderId?: string;
  externalModelId?: string;
  externalModelSource?: "default" | "native" | "creaone";
  /** 唯一模型指纹（切换模型/引擎时立即取消或退出撤销态） */
  modelKey: string;
  inputText: string;
  setInputText: (next: string) => void;
  attachments: readonly DraftAttachment[];
  replyQuotes: readonly ComposerReplyQuote[];
  selectedSkillId: string | null;
  pendingToolGroups: readonly ToolGroupId[];
  editingMessageActive: boolean;
  chatEntries: readonly ChatEntry[];
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  openSettings: (tab: "models" | "harnesses") => void;
  disabled?: boolean;
}

/** 计算附件快照指纹（ID + 名称，不读取附件内容） */
export function computeAttachmentsHash(attachments: readonly Pick<DraftAttachment, "id" | "name">[]): string {
  if (!attachments.length) return "none";
  return attachments.map((item) => `${item.id}:${item.name}`).join("|");
}

/** 计算 Agent 回复引用卡片指纹 */
export function computeQuotesHash(quotes: readonly Pick<ComposerReplyQuote, "id" | "text">[]): string {
  if (!quotes.length) return "none";
  return quotes.map((item) => `${item.id}:${item.text.length}`).join("|");
}

/** 计算按需工具组指纹（排序去重） */
export function computeToolGroupsHash(toolGroups: readonly string[]): string {
  if (!toolGroups.length) return "none";
  return [...new Set(toolGroups)].sort().join("|");
}

/** 将附件路径或名称裁剪为合法 basename（剔除目录前缀、换行和非法字符） */
export function extractAttachmentBasenames(attachments: readonly Pick<DraftAttachment, "name">[]): string[] {
  const names: string[] = [];
  for (const att of attachments) {
    if (names.length >= PROMPT_POLISH_MAX_ATTACHMENTS) break;
    const raw = att.name.trim();
    if (!raw) continue;
    const base = raw.split(/[\\/]/u).pop()?.trim() ?? "";
    if (!base || base.length > PROMPT_POLISH_MAX_ATTACHMENT_NAME_LENGTH || /[\r\n\0]/u.test(base)) continue;
    names.push(base);
  }
  return names;
}

/** 判定两个快照是否仍完全匹配（用于丢弃过期响应） */
export function isPolishSnapshotMatching(
  expected: Omit<PolishSnapshot, "requestId">,
  current: Omit<PolishSnapshot, "requestId">,
): boolean {
  return (
    expected.sessionId === current.sessionId &&
    expected.workspaceId === current.workspaceId &&
    expected.draftKey === current.draftKey &&
    expected.draftVersion === current.draftVersion &&
    expected.originalDraft === current.originalDraft &&
    expected.harnessId === current.harnessId &&
    expected.modelKey === current.modelKey &&
    expected.attachmentsHash === current.attachmentsHash &&
    expected.quotesHash === current.quotesHash &&
    expected.skillId === current.skillId &&
    expected.toolGroupsHash === current.toolGroupsHash
  );
}

/** 从可见对话流提取最近一轮 user / assistant 正文（剔除思考块、工具日志与内部事件） */
export function extractPreviousTurnContext(
  entries: readonly Pick<ChatEntry, "role" | "content" | "type" | "imported">[],
): { user?: string; assistant?: string } | undefined {
  let userText: string | undefined;
  let assistantText: string | undefined;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || !entry.content?.trim()) continue;
    if (entry.type === "harness_switch" || entry.type === "system") continue;
    if (assistantText === undefined && entry.role === "assistant") {
      const cleaned = sanitizePreviousAssistantText(entry.content);
      if (cleaned) assistantText = cleaned;
    } else if (userText === undefined && entry.role === "user") {
      const trimmed = entry.content.replace(/\0/gu, "").trim().slice(-PROMPT_POLISH_MAX_PREV_USER_CHARS);
      if (trimmed) userText = trimmed;
    }
    if (userText !== undefined && assistantText !== undefined) break;
  }

  if (!userText && !assistantText) return undefined;
  return {
    ...(userText ? { user: userText } : {}),
    ...(assistantText ? { assistant: assistantText } : {}),
  };
}

/** 从错误载荷提取完整绑定的回退候选模型信息（用于 40911 确认浮层） */
export function parseFallbackCandidate(data: unknown): PromptPolishFallbackCandidate | null {
  if (!data || typeof data !== "object") return null;
  const candidate = (data as { candidate?: unknown }).candidate;
  if (!candidate || typeof candidate !== "object") return null;
  const rec = candidate as Record<string, unknown>;
  if (
    typeof rec.providerId === "string" &&
    typeof rec.providerName === "string" &&
    typeof rec.modelId === "string" &&
    typeof rec.connectionRevision === "string" &&
    typeof rec.confirmationKey === "string"
  ) {
    return {
      providerId: rec.providerId,
      providerName: rec.providerName,
      modelId: rec.modelId,
      ...(typeof rec.connectionId === "string" ? { connectionId: rec.connectionId } : {}),
      connectionRevision: rec.connectionRevision,
      confirmationKey: rec.confirmationKey,
    };
  }
  return null;
}

/** 构造提交给后端的确认绑定对象（仅包含路由核对所需标识）。 */
export function toConfirmedFallback(
  candidate: PromptPolishFallbackCandidate,
): PromptPolishConfirmedFallback {
  return {
    providerId: candidate.providerId,
    modelId: candidate.modelId,
    ...(candidate.connectionId ? { connectionId: candidate.connectionId } : {}),
    connectionRevision: candidate.connectionRevision,
    confirmationKey: candidate.confirmationKey,
  };
}

/** 判定当前焦点是否允许安全恢复至输入框（用户已切到其他控件时绝不抢焦点）。 */
export function shouldRestoreComposerFocus(
  activeElement: Element | null | undefined,
  bodyElement: Element | null | undefined,
  textarea: Element | null | undefined,
  polishContainers: ReadonlyArray<Element | null | undefined>,
): boolean {
  if (!textarea) return false;
  if (!activeElement || activeElement === bodyElement) return true;
  if (activeElement === textarea) return true;
  return polishContainers.some((container) => Boolean(container && container.contains(activeElement)));
}

/** 构造润色请求载荷（不含附件字节、不含回复引用卡片、不含 Skill 正文） */
export function buildPolishRequestPayload(params: {
  draft: string;
  sessionId: string | null;
  workspaceId: string | null;
  activeHarness: HarnessId;
  nativeProviderId?: string;
  nativeModelId?: string;
  externalProviderId?: string;
  externalModelId?: string;
  externalModelSource?: "default" | "native" | "creaone";
  confirmedFallback?: PromptPolishConfirmedFallback;
  attachments: readonly Pick<DraftAttachment, "name">[];
  chatEntries: readonly Pick<ChatEntry, "role" | "content" | "type" | "imported">[];
}): PromptPolishRequest {
  const isNative = params.activeHarness === "creaone-native";
  const previousTurn = extractPreviousTurnContext(params.chatEntries);
  const files = extractDraftFileMentions(params.draft).slice(0, PROMPT_POLISH_MAX_FILES);
  const attachments = extractAttachmentBasenames(params.attachments);

  return {
    draft: params.draft,
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
    harnessId: params.activeHarness,
    ...(isNative
      ? {
          ...(params.nativeProviderId ? { providerId: params.nativeProviderId } : {}),
          ...(params.nativeModelId ? { modelId: params.nativeModelId } : {}),
          modelSource: "native" as const,
        }
      : {
          ...(params.externalProviderId ? { providerId: params.externalProviderId } : {}),
          ...(params.externalModelId ? { modelId: params.externalModelId } : {}),
          modelSource: params.externalModelSource ?? "default",
        }),
    ...(params.confirmedFallback ? { confirmedFallback: params.confirmedFallback } : {}),
    ...(previousTurn ? { previousTurn } : {}),
    attachments,
    files,
  };
}

/** 判断键盘事件是否为纯 Ctrl/Cmd+Z 撤销按键 */
export function isPlainUndoKeyEvent(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}): boolean {
  if (e.isComposing) return false;
  return (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z";
}

const UNDO_FLOAT_AUTO_CLOSE_MS = 3_500;
const SAME_AUTO_CLOSE_MS = 2_800;
const ERROR_FLOAT_AUTO_CLOSE_MS = 6_000;
const APPLIED_PULSE_MS = 720;

let nextRequestSeq = 0;

/**
 * CreaOne 输入舱「提示词润色」统一状态管理 Hook：
 * - 单实例快照绑定，任何会话/草稿/引擎/附件/引用/Skill/发送/IME 变更立即中止并丢弃过期响应；
 * - 显式三层模型路由配合确认浮层（仅本次 / 本会话内存记住 / 去配置辅助模型）；
 * - 提示气泡自动淡出与按钮撤销态解耦，关闭气泡后仍可点击按钮或按 Ctrl/Cmd+Z 撤销。
 */
export function useComposerPolish(options: UseComposerPolishOptions) {
  const {
    sessionId,
    workspaceId,
    activeHarness,
    nativeProviderId,
    nativeModelId,
    externalProviderId,
    externalModelId,
    externalModelSource,
    modelKey,
    inputText,
    setInputText,
    attachments,
    replyQuotes,
    selectedSkillId,
    pendingToolGroups,
    editingMessageActive,
    chatEntries,
    textareaRef,
    openSettings,
    disabled = false,
  } = options;

  const draftKey = draftKeyForSession(sessionId);
  const attachmentsHash = useMemo(() => computeAttachmentsHash(attachments), [attachments]);
  const quotesHash = useMemo(() => computeQuotesHash(replyQuotes), [replyQuotes]);
  const toolGroupsHash = useMemo(() => computeToolGroupsHash(pendingToolGroups), [pendingToolGroups]);

  const [explicitMode, setExplicitMode] = useState<"idle" | "confirm_fallback" | "confirm_replace" | "busy" | "same" | "error">("idle");
  const [undoEntry, setUndoEntry] = useState<PolishUndoEntry | null>(null);
  const [pendingReplace, setPendingReplace] = useState<PolishPendingReplace | null>(null);
  const [errorReason, setErrorReason] = useState("");
  const [errorBlocked, setErrorBlocked] = useState(false);
  const [fallbackCandidate, setFallbackCandidate] = useState<PromptPolishFallbackCandidate | null>(null);
  const [composing, setComposing] = useState(false);
  const [floatVisible, setFloatVisible] = useState(false);
  const [floatClosing, setFloatClosing] = useState(false);
  const [appliedPulse, setAppliedPulse] = useState(false);

  const draftVersionRef = useRef(0);
  const prevInputRef = useRef(inputText);
  const abortRef = useRef<AbortController | null>(null);
  const activeSnapshotRef = useRef<PolishSnapshot | null>(null);
  const sessionFallbackApprovedRef = useRef<Map<string, PromptPolishFallbackCandidate>>(new Map());
  const fallbackCacheKey = `${draftKey}::${modelKey}`;
  const floatAutoTimerRef = useRef<number | null>(null);
  const floatFadeTimerRef = useRef<number | null>(null);
  const sameTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const floatHoverRef = useRef(false);
  const floatRemainingMsRef = useRef(0);
  const floatStartedAtRef = useRef(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverHostRef = useRef<HTMLDivElement | null>(null);

  // 最新态 Ref，供异步回调无闭包陈旧风险地读取
  const latestStateRef = useRef({
    sessionId,
    workspaceId,
    draftKey,
    inputText,
    activeHarness,
    modelKey,
    attachmentsHash,
    quotesHash,
    selectedSkillId,
    toolGroupsHash,
  });
  latestStateRef.current = {
    sessionId,
    workspaceId,
    draftKey,
    inputText,
    activeHarness,
    modelKey,
    attachmentsHash,
    quotesHash,
    selectedSkillId,
    toolGroupsHash,
  };

  if (prevInputRef.current !== inputText) {
    prevInputRef.current = inputText;
    draftVersionRef.current += 1;
  }

  const clearFloatTimers = useCallback(() => {
    if (floatAutoTimerRef.current !== null) {
      window.clearTimeout(floatAutoTimerRef.current);
      floatAutoTimerRef.current = null;
    }
    if (floatFadeTimerRef.current !== null) {
      window.clearTimeout(floatFadeTimerRef.current);
      floatFadeTimerRef.current = null;
    }
  }, []);

  const clearSameTimer = useCallback(() => {
    if (sameTimerRef.current !== null) {
      window.clearTimeout(sameTimerRef.current);
      sameTimerRef.current = null;
    }
  }, []);

  const dismissFloat = useCallback((withFade = true) => {
    clearFloatTimers();
    floatRemainingMsRef.current = 0;
    if (!withFade) {
      setFloatClosing(false);
      setFloatVisible(false);
      return;
    }
    setFloatClosing(true);
    floatFadeTimerRef.current = window.setTimeout(() => {
      setFloatVisible(false);
      setFloatClosing(false);
      floatFadeTimerRef.current = null;
    }, 220);
  }, [clearFloatTimers]);

  const scheduleFloatAutoClose = useCallback((durationMs: number) => {
    clearFloatTimers();
    floatRemainingMsRef.current = durationMs;
    if (floatHoverRef.current) return;
    floatStartedAtRef.current = Date.now();
    floatAutoTimerRef.current = window.setTimeout(() => {
      floatAutoTimerRef.current = null;
      floatRemainingMsRef.current = 0;
      dismissFloat(true);
    }, durationMs);
  }, [clearFloatTimers, dismissFloat]);

  const showFloat = useCallback((autoCloseMs = 0) => {
    clearFloatTimers();
    setFloatClosing(false);
    setFloatVisible(true);
    if (autoCloseMs > 0) scheduleFloatAutoClose(autoCloseMs);
  }, [clearFloatTimers, scheduleFloatAutoClose]);

  const abortInFlight = useCallback(() => {
    const controller = abortRef.current;
    abortRef.current = null;
    activeSnapshotRef.current = null;
    if (controller) {
      controller.abort();
    }
    setExplicitMode((prev) => (prev === "busy" ? "idle" : prev));
  }, []);

  const cancelAll = useCallback((clearUndoState = true) => {
    clearSameTimer();
    abortInFlight();
    setFallbackCandidate(null);
    setPendingReplace(null);
    setErrorReason("");
    setErrorBlocked(false);
    setExplicitMode("idle");
    if (clearUndoState) {
      setUndoEntry(null);
      dismissFloat(false);
    }
  }, [abortInFlight, clearSameTimer, dismissFloat]);

  // 监测会话、工作空间、引擎、模型、附件、引用、Skill、工具组、编辑态变更：强制取消在途请求并退出撤销态
  const guardKeyRef = useRef({
    sessionId,
    workspaceId,
    activeHarness,
    modelKey,
    attachmentsHash,
    quotesHash,
    selectedSkillId,
    toolGroupsHash,
    editingMessageActive,
  });
  useEffect(() => {
    const prev = guardKeyRef.current;
    const changed =
      prev.sessionId !== sessionId ||
      prev.workspaceId !== workspaceId ||
      prev.activeHarness !== activeHarness ||
      prev.modelKey !== modelKey ||
      prev.attachmentsHash !== attachmentsHash ||
      prev.quotesHash !== quotesHash ||
      prev.selectedSkillId !== selectedSkillId ||
      prev.toolGroupsHash !== toolGroupsHash ||
      prev.editingMessageActive !== editingMessageActive;
    guardKeyRef.current = {
      sessionId,
      workspaceId,
      activeHarness,
      modelKey,
      attachmentsHash,
      quotesHash,
      selectedSkillId,
      toolGroupsHash,
      editingMessageActive,
    };
    if (!changed) return;
    draftVersionRef.current += 1;
    // 若刚才恰好是润色自身写入导致的变更则不会进入这里（以上均为外部环境/附带态变化）
    cancelAll(true);
  }, [
    sessionId,
    workspaceId,
    activeHarness,
    modelKey,
    attachmentsHash,
    quotesHash,
    selectedSkillId,
    toolGroupsHash,
    editingMessageActive,
    cancelAll,
  ]);

  // 卸载清理所有计时器与请求
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      clearFloatTimers();
      clearSameTimer();
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, [clearFloatTimers, clearSameTimer]);

  // 推导当前有效状态机模式
  const undoMatchesCurrent = Boolean(
    undoEntry &&
    undoEntry.draftKey === draftKey &&
    undoEntry.sessionId === sessionId &&
    undoEntry.polishedDraft === inputText &&
    undoEntry.harnessId === activeHarness &&
    undoEntry.modelKey === modelKey &&
    undoEntry.attachmentsHash === attachmentsHash &&
    undoEntry.quotesHash === quotesHash &&
    undoEntry.skillId === selectedSkillId &&
    undoEntry.toolGroupsHash === toolGroupsHash
  );

  const mode: PolishMode =
    explicitMode === "busy"
      ? "busy"
      : explicitMode === "confirm_fallback"
        ? "confirm_fallback"
        : explicitMode === "confirm_replace"
          ? "confirm_replace"
          : explicitMode === "error"
            ? "error"
            : explicitMode === "same"
              ? "same"
              : undoMatchesCurrent
                ? "undo"
                : inputText.trim()
                  ? "ready"
                  : "rest";

  const performUndo = useCallback(() => {
    if (!undoMatchesCurrent || !undoEntry) return false;
    clearFloatTimers();
    clearSameTimer();
    const targetText = undoEntry.originalDraft;
    setUndoEntry(null);
    setExplicitMode("idle");
    setFloatVisible(false);
    setFloatClosing(false);
    prevInputRef.current = targetText;
    draftVersionRef.current += 1;
    setInputText(targetText);
    const focusIfAllowed = () => {
      const textarea = textareaRef.current;
      if (
        shouldRestoreComposerFocus(
          document.activeElement,
          document.body,
          textarea,
          [wrapRef.current, popoverHostRef.current],
        )
      ) {
        textarea?.focus();
        return true;
      }
      return false;
    };
    if (focusIfAllowed()) {
      window.setTimeout(() => {
        const el = textareaRef.current;
        if (el && document.activeElement === el) {
          el.setSelectionRange(targetText.length, targetText.length);
        }
      }, 0);
    }
    return true;
  }, [clearFloatTimers, clearSameTimer, setInputText, textareaRef, undoEntry, undoMatchesCurrent]);

  const applyPolishedText = useCallback((originalDraft: string, nextText: string) => {
    prevInputRef.current = nextText;
    draftVersionRef.current += 1;
    setInputText(nextText);
    setPendingReplace(null);
    setUndoEntry({
      draftKey,
      sessionId,
      originalDraft,
      polishedDraft: nextText,
      harnessId: activeHarness,
      modelKey,
      attachmentsHash,
      quotesHash,
      skillId: selectedSkillId,
      toolGroupsHash,
    });
    setExplicitMode("idle");
    showFloat(UNDO_FLOAT_AUTO_CLOSE_MS);

    // 触发克制脉冲并在用户未切到其他控件时才恢复焦点（绝不抢焦点，绝不自动发送）
    setAppliedPulse(false);
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    window.requestAnimationFrame(() => {
      setAppliedPulse(true);
      pulseTimerRef.current = window.setTimeout(() => {
        setAppliedPulse(false);
        pulseTimerRef.current = null;
      }, APPLIED_PULSE_MS);
    });
    if (
      shouldRestoreComposerFocus(
        document.activeElement,
        document.body,
        textareaRef.current,
        [wrapRef.current, popoverHostRef.current],
      )
    ) {
      textareaRef.current?.focus();
    }
  }, [
    activeHarness,
    attachmentsHash,
    draftKey,
    modelKey,
    quotesHash,
    selectedSkillId,
    sessionId,
    setInputText,
    showFloat,
    textareaRef,
    toolGroupsHash,
  ]);

  const confirmPendingReplace = useCallback(() => {
    if (!pendingReplace || pendingReplace.originalDraft !== inputText) {
      setPendingReplace(null);
      setExplicitMode("idle");
      dismissFloat(false);
      return;
    }
    applyPolishedText(pendingReplace.originalDraft, pendingReplace.candidateText);
  }, [applyPolishedText, dismissFloat, inputText, pendingReplace]);

  const dismissPendingReplace = useCallback(() => {
    setPendingReplace(null);
    setExplicitMode("idle");
    dismissFloat(false);
  }, [dismissFloat]);

  const startPolish = useCallback(async (explicitCandidate?: PromptPolishFallbackCandidate) => {
    if (disabled || composing) return;
    clearSameTimer();

    // 润色中再次点击 → 立即取消
    if (explicitMode === "busy" || abortRef.current) {
      abortInFlight();
      dismissFloat(false);
      return;
    }

    // 撤销态点击 → 恢复原文
    if (mode === "undo") {
      performUndo();
      return;
    }

    // 确认浮层开启时再次点击按钮 → 关闭浮层
    if (explicitMode === "confirm_fallback" && !explicitCandidate) {
      setFallbackCandidate(null);
      setExplicitMode("idle");
      dismissFloat(false);
      return;
    }
    if (explicitMode === "confirm_replace" && !explicitCandidate) {
      dismissPendingReplace();
      return;
    }

    const originalDraft = inputText;
    if (!originalDraft.trim()) return;

    // 超出硬上限时明确报错拒绝，严禁截断草稿
    if (originalDraft.length > PROMPT_POLISH_MAX_DRAFT_CHARS) {
      setErrorBlocked(false);
      setErrorReason(`草稿超出润色输入上限（最多 ${PROMPT_POLISH_MAX_DRAFT_CHARS.toLocaleString("en-US")} 字符）`);
      setExplicitMode("error");
      showFloat(ERROR_FLOAT_AUTO_CLOSE_MS);
      return;
    }

    // 草稿明显凭据前置检查：不发出网络请求，直接提示用户移除
    const credentialLabel = detectObviousDraftCredentials(originalDraft);
    if (credentialLabel) {
      setErrorBlocked(false);
      setErrorReason(`检测到草稿包含疑似敏感凭据（${credentialLabel}），请先移除后再润色`);
      setExplicitMode("error");
      showFloat(ERROR_FLOAT_AUTO_CLOSE_MS);
      return;
    }

    const cachedCandidate = sessionFallbackApprovedRef.current.get(fallbackCacheKey);
    const activeCandidate = explicitCandidate ?? cachedCandidate;
    const confirmedFallback = activeCandidate ? toConfirmedFallback(activeCandidate) : undefined;

    const requestId = `polish-${Date.now()}-${++nextRequestSeq}`;
    const snapshot: PolishSnapshot = {
      requestId,
      sessionId,
      workspaceId,
      draftKey,
      draftVersion: draftVersionRef.current,
      originalDraft,
      harnessId: activeHarness,
      modelKey,
      attachmentsHash,
      quotesHash,
      skillId: selectedSkillId,
      toolGroupsHash,
    };

    const controller = new AbortController();
    abortRef.current = controller;
    activeSnapshotRef.current = snapshot;
    setFallbackCandidate(null);
    setErrorReason("");
    setErrorBlocked(false);
    setExplicitMode("busy");
    showFloat(0);

    try {
      const payload = buildPolishRequestPayload({
        draft: originalDraft,
        sessionId,
        workspaceId,
        activeHarness,
        nativeProviderId,
        nativeModelId,
        externalProviderId,
        externalModelId,
        externalModelSource,
        confirmedFallback,
        attachments,
        chatEntries,
      });

      const result = await apiClient.polishPrompt(payload, controller.signal);

      // 二次快照校验：任意字段失配则静默丢弃响应，绝不跨会话污染
      if (abortRef.current !== controller || activeSnapshotRef.current?.requestId !== requestId) {
        return;
      }
      const latest = latestStateRef.current;
      const currentSnap = {
        sessionId: latest.sessionId,
        workspaceId: latest.workspaceId,
        draftKey: latest.draftKey,
        draftVersion: draftVersionRef.current,
        originalDraft: latest.inputText,
        harnessId: latest.activeHarness,
        modelKey: latest.modelKey,
        attachmentsHash: latest.attachmentsHash,
        quotesHash: latest.quotesHash,
        skillId: latest.selectedSkillId,
        toolGroupsHash: latest.toolGroupsHash,
      };
      if (!isPolishSnapshotMatching(snapshot, currentSnap)) {
        abortRef.current = null;
        activeSnapshotRef.current = null;
        setExplicitMode("idle");
        dismissFloat(false);
        return;
      }

      abortRef.current = null;
      activeSnapshotRef.current = null;

      // 前端再次执行确定性字面量与纯净度校验
      const clientCheck = validatePolishedOutput(originalDraft, result.text, {
        files: payload.files,
        attachments: payload.attachments,
      });
      if (!clientCheck.ok) {
        setErrorBlocked(false);
        setErrorReason(clientCheck.reason);
        setExplicitMode("error");
        showFloat(ERROR_FLOAT_AUTO_CLOSE_MS);
        return;
      }

      if (result.unchanged || clientCheck.unchanged) {
        setUndoEntry(null);
        setExplicitMode("same");
        showFloat(0);
        sameTimerRef.current = window.setTimeout(() => {
          setExplicitMode((prev) => (prev === "same" ? "idle" : prev));
          dismissFloat(true);
          sameTimerRef.current = null;
        }, SAME_AUTO_CLOSE_MS);
        return;
      }

      const nextText = clientCheck.text;
      if (result.requiresConfirmation || clientCheck.requiresConfirmation) {
        setPendingReplace({
          originalDraft,
          candidateText: nextText,
          reason:
            result.confirmationReason
            ?? clientCheck.confirmationReason
            ?? "润色结果可能扩大了操作范围，请对比原文后确认是否替换",
        });
        setExplicitMode("confirm_replace");
        showFloat(0);
        return;
      }

      applyPolishedText(originalDraft, nextText);
    } catch (err) {
      if (abortRef.current !== controller || activeSnapshotRef.current?.requestId !== requestId) {
        return;
      }
      abortRef.current = null;
      activeSnapshotRef.current = null;

      if (controller.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
        setExplicitMode("idle");
        dismissFloat(false);
        return;
      }

      if (err instanceof ApiError && (err.code === 40911 || err.reason === "polish_fallback_confirmation")) {
        // 后端要求重新确认时清除旧的绑定缓存，避免失效连接版本继续复用
        sessionFallbackApprovedRef.current.delete(fallbackCacheKey);
        const candidate = parseFallbackCandidate(err.data);
        setFallbackCandidate(candidate);
        setExplicitMode("confirm_fallback");
        showFloat(0);
        return;
      }

      const isBlocked = err instanceof ApiError && (err.code === 40910 || err.reason === "polish_utility_required");
      setErrorBlocked(isBlocked);
      setErrorReason(err instanceof Error && err.message ? err.message : "润色失败，已保留原草稿");
      setExplicitMode("error");
      showFloat(isBlocked ? 0 : ERROR_FLOAT_AUTO_CLOSE_MS);
    }
  }, [
    abortInFlight,
    activeHarness,
    applyPolishedText,
    attachments,
    attachmentsHash,
    chatEntries,
    clearSameTimer,
    composing,
    disabled,
    dismissFloat,
    dismissPendingReplace,
    draftKey,
    explicitMode,
    externalModelId,
    externalModelSource,
    externalProviderId,
    fallbackCacheKey,
    inputText,
    mode,
    modelKey,
    nativeModelId,
    nativeProviderId,
    performUndo,
    quotesHash,
    selectedSkillId,
    sessionId,
    showFloat,
    toolGroupsHash,
    workspaceId,
  ]);

  const confirmFallbackOnce = useCallback(() => {
    if (!fallbackCandidate) return;
    void startPolish(fallbackCandidate);
  }, [fallbackCandidate, startPolish]);

  const confirmFallbackForSession = useCallback(() => {
    if (!fallbackCandidate) return;
    sessionFallbackApprovedRef.current.set(fallbackCacheKey, fallbackCandidate);
    void startPolish(fallbackCandidate);
  }, [fallbackCacheKey, fallbackCandidate, startPolish]);

  const dismissFallback = useCallback(() => {
    setFallbackCandidate(null);
    setExplicitMode("idle");
    dismissFloat(false);
  }, [dismissFloat]);

  const openModelSettings = useCallback(() => {
    dismissFallback();
    openSettings("models");
  }, [dismissFallback, openSettings]);

  const onUserEdit = useCallback(() => {
    clearSameTimer();
    if (abortRef.current) abortInFlight();
    setUndoEntry(null);
    setFallbackCandidate(null);
    setErrorReason("");
    setErrorBlocked(false);
    setExplicitMode("idle");
    dismissFloat(false);
  }, [abortInFlight, clearSameTimer, dismissFloat]);

  const onCompositionStart = useCallback(() => {
    setComposing(true);
    onUserEdit();
  }, [onUserEdit]);

  const onCompositionEnd = useCallback(() => {
    setComposing(false);
  }, []);

  const onTextareaPointerDown = useCallback(() => {
    if (floatVisible && (mode === "undo" || mode === "same" || mode === "error")) {
      dismissFloat(true);
    }
  }, [dismissFloat, floatVisible, mode]);

  const onTextareaKeyDownCapture = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (mode === "undo" && isPlainUndoKeyEvent(e.nativeEvent)) {
        e.preventDefault();
        e.stopPropagation();
        performUndo();
      }
    },
    [mode, performUndo],
  );

  const onFloatPointerEnter = useCallback(() => {
    floatHoverRef.current = true;
    if (floatAutoTimerRef.current !== null) {
      floatRemainingMsRef.current = Math.max(800, floatRemainingMsRef.current - (Date.now() - floatStartedAtRef.current));
      window.clearTimeout(floatAutoTimerRef.current);
      floatAutoTimerRef.current = null;
    }
  }, []);

  const onFloatPointerLeave = useCallback(() => {
    floatHoverRef.current = false;
    if (floatVisible && !floatClosing && floatRemainingMsRef.current > 0 && (mode === "undo" || mode === "error")) {
      scheduleFloatAutoClose(floatRemainingMsRef.current);
    }
  }, [floatClosing, floatVisible, mode, scheduleFloatAutoClose]);

  // Esc 关闭气泡或回退确认浮层；点击外部关闭回退确认浮层
  useEffect(() => {
    if (!floatVisible && mode !== "confirm_fallback" && mode !== "confirm_replace") return;
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (mode === "confirm_fallback") {
        dismissFallback();
      } else if (mode === "confirm_replace") {
        dismissPendingReplace();
      } else if (floatVisible && (mode === "undo" || mode === "same" || mode === "error")) {
        dismissFloat(true);
      }
    };
    const onDocPointerDown = (e: PointerEvent) => {
      if (mode !== "confirm_fallback" && mode !== "confirm_replace") return;
      const target = e.target as Node | null;
      if (target && (popoverHostRef.current?.contains(target) || wrapRef.current?.contains(target))) {
        return;
      }
      if (mode === "confirm_fallback") dismissFallback();
      else dismissPendingReplace();
    };
    document.addEventListener("keydown", onDocKeyDown);
    document.addEventListener("pointerdown", onDocPointerDown);
    return () => {
      document.removeEventListener("keydown", onDocKeyDown);
      document.removeEventListener("pointerdown", onDocPointerDown);
    };
  }, [dismissFallback, dismissFloat, dismissPendingReplace, floatVisible, mode]);

  const buttonLabel =
    mode === "rest"
      ? "润色提示词（输入内容后可用）"
      : mode === "busy"
        ? "正在润色，点击取消"
        : mode === "undo"
          ? "撤销润色（Ctrl/Cmd+Z）"
          : mode === "same"
            ? "原文已清晰，无需修改"
            : mode === "confirm_fallback"
              ? "选择润色使用的模型"
              : mode === "confirm_replace"
                ? "对比并确认是否替换草稿"
                : mode === "error"
                  ? `润色失败，点击重试：${errorReason}`
                  : "润色提示词";

  return {
    mode,
    buttonLabel,
    buttonDisabled: disabled || composing || mode === "rest",
    appliedPulse,
    floatVisible,
    floatClosing,
    errorReason,
    errorBlocked,
    fallbackCandidate,
    pendingReplace,
    wrapRef,
    popoverHostRef,
    startPolish,
    performUndo,
    dismissFloat: () => dismissFloat(true),
    confirmFallbackOnce,
    confirmFallbackForSession,
    dismissFallback,
    confirmPendingReplace,
    dismissPendingReplace,
    openModelSettings,
    cancelAll,
    onUserEdit,
    onCompositionStart,
    onCompositionEnd,
    onTextareaPointerDown,
    onTextareaKeyDownCapture,
    onFloatPointerEnter,
    onFloatPointerLeave,
  };
}
