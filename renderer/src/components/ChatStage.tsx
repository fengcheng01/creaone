// Lucian UX/UI Prompt #078 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#078
/**
 * 中间主对话交互区组件
 * 包含 4 大场景切换、Prompt Cache 提示条、流式消息与思考渲染、工具轨迹折叠卡、
 * L2/L3 风险审批卡、会话压缩摘要卡、/ 斜杠命令面板、右下角模型选择器与底部 Harness 遥测栏
 */

import { TaskReturn, TaskSourceReturn } from "./TaskCenter";
import "../styles/bot-roundtable.css";
import { WorkflowIcon } from "./ui/WorkflowIcon";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Bot, Brain, CornerDownRight, LoaderCircle, ArrowUp, Bug, ChevronDown, ChevronUp, ClipboardCheck, CodeXml, FileText, ListPlus, MonitorSmartphone, MoreVertical, Paperclip,
  Plus, Quote, ShieldCheck, ShieldAlert, Square, Workflow, Wrench, X
} from "lucide-react";
import { useOpenSession } from "../hooks/useOpenSession";
import { apiClient } from "../api/client";
import {
  resolveSceneMeta,
  type AgentTaskRecord,
  type ChatEntry,
  type CollaborationMode,
  type DraftAttachment,
  type ExtensionSkill,
  type HarnessId,
  type OrchestrationPreflightResult,
  type PendingApprovalRecord,
  type PublicAgentModelConnection,
  type SceneConfig,
  type SessionHandoffOption,
  type StartWorkflowInput,
  type WorkflowRun,
  type WorkflowRunMode,
  type ReasoningLevel
} from "../types/contract";
import {
  AttachmentLightbox,
  AttachmentThumb,
  MessageAttachments,
  type LightboxImageItem
} from "./AttachmentPreview";
import { HistoryBlock } from "./HistoryBlock";
import { MessageFinder } from "./MessageFinder";
import { MessageQueueBar } from "./MessageQueueBar";
import {
  COLLABORATION_MODE_OPTIONS, readCollaborationModes, rememberCollaborationMode,
  resolveCollaborationModeMeta, resolveComposerCollaborationMode
} from "../utils/collaborationMode";
import { TurnInputBar } from "./TurnInputBar";
import { ConfirmDialog } from "./ConfirmDialog";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { WorkflowRunCard } from "./WorkflowRunCard";
import {
  composeMessageWithQuotes,
  fitComposerReplyQuote,
  parseMessageQuoteBlocks
} from "../utils/messageQuote";
import { resolveOutgoingMessageMode } from "../utils/messageQueue";
import { pendingStopAndSend, resolveStopAndSendGate } from "../utils/turnInput";
import { contextStatusLabel, contextStatusLines, contextStatusTone } from "../utils/contextStatus";
import { ToolGroupOptionsList } from "./ToolGroupPicker";
import { toolGroupLabels } from "../utils/toolGroups";
import {
  commitEngineModelSelection,
  formatComposerModelParts,
  nextInputAfterSlashBack,
  nextInputAfterSlashPick,
  resolveSlashMenuState,
  type SwitchSessionHarnessOptions
} from "../utils/harnessModelSelection";
import { desktopPermissionMeta, formatDesktopGrantSummary, macOsUpgradePermissionHint } from "../utils/computerUse";
import { buildDesktopStatusPillModel } from "../utils/desktopStatusPill";
import { computeFloatingTooltipPosition, type TooltipPosition } from "../utils/floatingTooltip";
import type { DesktopPermissionKey } from "../types/contract";
import {
  FILE_INPUT_ACCEPT,
  MAX_ATTACHMENTS_PER_MESSAGE,
  attachmentInputKey,
  classifyClipboard,
  createLocalAttachmentId,
  draftsToAttachmentInputs,
  extractRetryAttachments,
  isServerAttachmentId,
  revokeAttachmentPreviewUrl
} from "../utils/attachments";
import {
  appendEditCopyAttachments,
  closeMessageEditCopy,
  createEditInstanceId,
  createLongTextConvertRegistry,
  openMessageEditCopy,
  settleEditCopyAttachment,
  updateMessageEditCopy,
  type MessageEditCopy,
  type MessageEditCopyMap,
} from "../utils/editMessageDraft";
import {
  groupHarnessChoices,
  mergeHarnessHandoffEntries,
  resolveHandoffModeLabel,
  resolveHarnessDisplayMeta,
  shouldShowPersonalHarnessHint
} from "../utils/harness";
import {
  HARD_DENY_GUARDRAILS,
  PERMISSION_MODE_OPTIONS,
  resolvePermissionModeMeta
} from "../utils/permissions";
import { REASONING_LABELS, REASONING_OPTION_LABELS } from "../utils/reasoning";
import {
  isSupportedOpenCodeSharedModelVersion,
  openCodeSharedModelVersionError
} from "../../../common/opencode-version.ts";
import { filterEnabledChatSkills } from "../utils/skills";
import { shortcutDisplayText } from "../utils/appShortcuts";
import { shortcutMatchesEvent } from "../../../common/shortcuts.ts";
import {
  describeCacheTelemetry,
  formatCompactTokens,
  effectiveContextBudget,
  recoverLegacyStats,
  contextPercentLabel,
  formatContextWindowTag,
  isMagpieModelProvider,
  resolveModelOptionMeta,
  shouldShowMagpie,
  type ModelOptionMeta
} from "../utils/telemetry";
import {
  formatContextWindowBadge,
  formatContextWindowTooltip
} from "../utils/modelContext";
import {
  composerTextStore,
  draftKeyForSession,
  useComposerQuotes,
  useComposerText,
  useComposerTruncatedFromLength
} from "../stores/composerDrafts";
import {
  buildLongTextAttachmentConversion,
  evaluateComposerBudget,
  type LongTextAttachmentConversion,
} from "../utils/composerBudget";
import { rememberBotFocus } from "../utils/botFocus";
import { rememberTaskFocus } from "../utils/taskFocus";
import { useComposerPolish } from "../hooks/useComposerPolish";
import {
  computeBottomScrollTarget,
  resolveFollowOnNewContent,
  resolveScrollEventState,
  shouldCaptureChatScroll,
  shouldFollowChatBottom
} from "../utils/chatScroll";
import {
  captureChatScroll,
  clearTraySnapshot,
  patchTraySnapshot,
  readTraySnapshot,
  restoreChatScroll,
  type StoredChatScroll
} from "../utils/traySnapshot";
import {
  buildRetrySourceMap,
  timelineTimestamps,
  copyTextToClipboard,
  summarizeEditTargetPreview
} from "../utils/chatUi";
import { collectOrphanPendingApprovals } from "../utils/approvals";
import {
  CANCEL_DOCK_APPROVAL_FOCUS_EVENT,
  LOCATE_DOCK_APPROVAL_EVENT,
  clampApprovalIndex,
  collectDockApprovals,
  requestDockApprovalFocus,
} from "../utils/approvalDecision";
import { summarizeTurnEvidence } from "../utils/turnEvidence";
import { useAttachmentPreviewUrls } from "../hooks/usePreviewTickets";
import {
  isAgentTaskActive, resolveBackgroundWorkerState
} from "../utils/agentTasks";
import {
  WORKFLOW_MODE_OPTIONS,
  filterWorkflowRunsBySession,
  isWorkflowRunActive,
  orchestrationImplementationMode,
  orchestrationRoleMeta,
  parseOrchestrateCommand,
  resolveModeRequiredRoles,
  sortWorkflowRunsForTimeline
} from "../utils/orchestration";
import { projectEventsToChatEntries, useWorkbench } from "../stores/workbench";
import { reconcileChatEntriesWithActiveApprovals } from "../utils/approvals";
import { AgentTaskCardsBlock, TaskContext } from "./chat/AgentTasks";
import {
  AssistantMessageCard,
  ApprovalHistoryAnchor,
  CompactedSummaryCard,
  HarnessSwitchedCard,
  LiveActivity,
  PendingApprovalCard,
  SessionStatsReadout,
  UserMessageContent
} from "./chat/ChatMessageCards";
type SlashCommandId = "/orchestrate" | "/flow" | "/compact" | "/skill" | "/new" | "/model" | "/mcp" | "/settings";

interface SlashCommandItem {
  id: SlashCommandId;
  title: string;
  desc: string;
  badge: string;
  keywords: string[];
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: "/orchestrate",
    title: "启动多 Agent 闭环编排",
    desc: "按规划 -> 门禁 -> 前后端实现 -> 只读审测 -> 汇报闭环交付（支持 /orchestrate 需求）",
    badge: "编排",
    keywords: ["orchestrate", "workflow", "pipeline", "bianpai", "编排", "协同", "流水线"]
  },
  {
    id: "/flow",
    title: "打开自由流程图",
    desc: "自己增删角色、连接依赖并选择触发方式；运行严格按保存的图执行",
    badge: "流程",
    keywords: ["flow", "dag", "graph", "ziyou", "流程", "流程图", "自由编排", "角色"]
  },
  {
    id: "/compact",
    title: "压缩上下文历史",
    desc: "调用辅助模型浓缩早期对话并存入摘要，释放上下文窗口",
    badge: "压缩",
    keywords: ["compact", "yasuo", "压缩", "摘要", "上下文", "释放"]
  },
  {
    id: "/skill",
    title: "挂载工作法 Skill",
    desc: "打开工作法 Skill 子面板检索挂载，也可在 / 后直接输入 Skill 名称",
    badge: "技能",
    keywords: ["skill", "jineng", "技能", "工作法", "挂载"]
  },
  {
    id: "/new",
    title: "新建会话",
    desc: "在当前工作空间开启全新对话并刷新上下文缓存",
    badge: "新建",
    keywords: ["new", "xinjian", "新建", "清空", "会话"]
  },
  {
    id: "/model",
    title: "切换主模型 / 路由组",
    desc: "打开右下角可搜索模型选择器，切换模型或本地路由组",
    badge: "模型",
    keywords: ["model", "moxing", "模型", "路由"]
  },
  {
    id: "/mcp",
    title: "MCP 服务配置",
    desc: "打开设置中心的标准 MCP 服务管理与工具探测面板",
    badge: "MCP",
    keywords: ["mcp", "tools", "工具", "服务"]
  },
  {
    id: "/settings",
    title: "打开设置中心",
    desc: "管理插件与技能、模型供应商、MCP 与两级记忆",
    badge: "设置",
    keywords: ["settings", "config", "shezhi", "设置", "配置"]
  }
];

/** 按关键词匹配已启用工作法 Skill；一级斜杠菜单与 /skill 子面板共用同一检索规则 */
function filterSlashSkills(enabledSkills: ExtensionSkill[], scenes: SceneConfig[], rawQuery: string): ExtensionSkill[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return enabledSkills;
  return enabledSkills.filter((sk) => {
    const sceneLabel = resolveSceneMeta(sk.scene, scenes).label;
    return (
      sk.name.toLowerCase().includes(q) ||
      (sk.description ?? "").toLowerCase().includes(q) ||
      sceneLabel.toLowerCase().includes(q) ||
      sk.source.toLowerCase().includes(q) ||
      sk.contentMd.toLowerCase().includes(q)
    );
  });
}

/** 没有协同任务的回合共用同一个空数组，保证传给消息卡片的引用稳定 */
const EMPTY_TASKS: AgentTaskRecord[] = [];
/** H05：模块级长文转附件跨会话注册表，切走会话后再返回仍可复用已就绪附件，不重复上传。 */
const longTextConvertRegistry = createLongTextConvertRegistry();

function createReplyQuoteId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `quote-${globalThis.crypto.randomUUID()}`;
  }
  return `quote-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function WorkspaceTitle({ name }: { name: string }) {
  // 项目名截断时保留末尾的分支或版本标识。
  const chars = Array.from(name);
  const split = Math.max(1, chars.length - 5);
  return (
    <span className="welcome-workspace" title={name} tabIndex={0}>
      <span>{chars.slice(0, split).join("")}</span>{chars.slice(split).join("")}
    </span>
  );
}

const projectStarters = [
  { scene: "coding", icon: CodeXml, title: "梳理项目", text: "请梳理当前项目的目录结构、核心模块和启动方式，标出关键文件。" },
  { scene: "triage", icon: Bug, title: "排查问题", text: "请根据下面的现象和日志定位原因，给出复现步骤与修复建议。\n" },
  { scene: "review", icon: ClipboardCheck, title: "评审需求", text: "请评审以下需求，列出待澄清的问题、边界条件和验收标准。\n" },
  { scene: "office", icon: FileText, title: "整理文档", text: "请整理所附材料，提炼关键结论，并按负责人和截止时间列出待办事项。" }
];

const personalStarters = [
  { scene: "office", icon: FileText, title: "撰写周报", text: "请根据以下工作记录撰写周报，分别列出本周成果、风险与下周计划。\n" },
  ...projectStarters.slice(1)
];

export const ChatStage: React.FC = () => {
  const {
    runtimeStatus,
    reconnectRuntime,
    activeWorkspace,
    activeSession,
    activeScene,
    activePermissionMode,
    scenes,
    chatEntries: liveEntries,
    history,
    sourceTask,
    setSourceTask,
    loadEarlier,
    loadingSessionData,
    loadingSessionMessages,
    approvalLoadState,
    isStreaming,
    isStopping,
    streamingTurnId,
    sessionStats: reportedStats,
    compactingSession,
    contextStatus,
    compactCurrentSession,
    attachments: rawAttachments,
    selectedSkillId: rawSelectedSkillId,
    plugins,
    skills,
    models,
    discoveredContextWindows,
    modelContextWindows,
    modelContextWindowsLoaded,
    currentModelContextResolution,
    magpieStatus,
    selectedModelKey,
    setSelectedModelKey,
    reasoningLevel,
    supportedReasoningLevels,
    setReasoningLevel,
    harnesses,
    activeHarness,
    activeHarnessInfo,
    switchingHarness,
    selectedHarnessModelId,
    selectedHarnessProviderId,
    selectedHarnessModelSource,
    setSelectedHarnessModelId,
    switchSessionHarness,
    cacheDirty,
    createSession,
    switchScene,
    switchPermissionMode,
    savingAgentKeepAlive,
    setAgentKeepAlive,
    sendGuidance,
    sendMessage,
    summarizeBackgroundWorkers,
    messageQueue,
    editQueue,
    abortGeneration,
    stopBackgroundWorkers,
    stoppingBackgroundWorkers,
    turnInput,
    stopAndSend,
    resolveTurnInput,
    pendingApprovals,
    resolvingApprovalIds,
    resolveApproval,
    recheckApprovals,
    desktopState,
    resolvingDesktopHandoff,
    resolveDesktopHandoff,
    revokeDesktopGrant,
    stopDesktopSession,
    refreshDesktopPermissions,
    continueAfterDesktopPermission,
    sessionTasks,
    taskProgress,
    chatFeed,
    cancelAgentTask,
    orchestrationProfile,
    sessionWorkflows,
    hasActiveWorkflow,
    preflightOrchestration,
    startWorkflow,
    queueWorkflow,
    approveWorkflow,
    abortWorkflow,
    exportWorkflowMarkdown,
    rightCollapsed,
    toggleRightPanel,
    closeDeliverable,
    setRightTab,
    diffTimeline,
    tablePreviews,
    tablePreviewTurnIds,
    openTurnDiff,
    openTurnTable,
    removeAttachment: rawRemoveAttachment,
    retryAttachment: rawRetryAttachment,
    enqueueAttachmentFiles,
    uploadStandaloneAttachmentFiles,
    setSelectedSkillId: rawSetSelectedSkillId,
    pendingToolGroups,
    togglePendingToolGroup,
    refreshContextCache,
    openSettings,
    openOrchestratorStudio,
    openDagStudio,
    appShortcuts,
    osStyle,
    setMainView,
    runFocus,
    clearRunFocus,
    pushToast
  } = useWorkbench();
  const sessionInteractionBlocked = loadingSessionData
    || (Boolean(activeSession?.id) && approvalLoadState !== "ready");
  /** 普通待审批或审批状态未核对完成时：发送、排队、引导本轮均暂停，输入框内容仅作草稿。 */
  const composerDraftOnly = Boolean(activeSession?.id) && !loadingSessionData
    && (approvalLoadState !== "ready" || pendingApprovals.length > 0);
  /** 待审批或审批未核对完成时：输入框内容只作为草稿保留，placeholder 和提示明确表达“仅草稿”。 */
  const composerDraftOnlyHint = !activeSession?.id
    ? null
    : approvalLoadState !== "ready"
      ? "审批状态核对中 · 当前输入仅保留草稿…"
      : pendingApprovals.length > 0
        ? "请先处理上方待确认操作 · 当前输入仅保留草稿…"
        : null;

  const chatEntries = useMemo(() => mergeHarnessHandoffEntries(
    history.pages.length ? history.pages.flat().concat(liveEntries) : liveEntries
  ), [history.pages, liveEntries]);
  const [record, setRecord] = useState<{ task: typeof sourceTask; entries: ChatEntry[]; error?: string }>();
  useEffect(() => {
    if (!sourceTask) { setRecord(undefined); return; }
    const controller = new AbortController();
    const { signal } = controller;
    void apiClient.sourceTurn(sourceTask.sessionId, sourceTask.turnId, signal).then(events => {
      if (!signal.aborted) setRecord({ task: sourceTask, entries: projectEventsToChatEntries(events, harnesses) });
    }).catch(error => {
      if (!signal.aborted) setRecord({ task: sourceTask, entries: [], error: error.message });
    });
    return () => controller.abort();
  }, [sourceTask, harnesses]);
  useLayoutEffect(() => {
    if (record?.task && record.task === sourceTask) {
      document.querySelector(".source-task .source-step")?.scrollIntoView({ block: "nearest" });
    }
  }, [record, sourceTask]);
  const historyStart = history.before !== null && chatEntries[0]?.createdAt ? Date.parse(chatEntries[0].createdAt) : 0;
  const activeDraftSessionId = activeSession?.id ?? null;
  const activeDraftKey = draftKeyForSession(activeDraftSessionId);
  const activeSessionIdRef = useRef<string | null>(activeDraftSessionId);
  activeSessionIdRef.current = activeDraftSessionId;
  const visibleSession = useRef(activeDraftSessionId);
  visibleSession.current = activeDraftSessionId;
  // H03/P1：历史消息编辑副本按会话键独立存储，editCopiesRef 作为同步权威来源，
  // 禁止在渲染期覆盖，确保异步附件上传的 isItemActive/结算检查与发送检查始终读到最新副本。
  const [editCopiesBySession, setEditCopiesBySession] = useState<MessageEditCopyMap>({});
  const editCopiesRef = useRef<MessageEditCopyMap>(editCopiesBySession);
  const commitEditCopies = useCallback((updater: (prev: MessageEditCopyMap) => MessageEditCopyMap) => {
    const prev = editCopiesRef.current;
    const next = updater(prev);
    if (next === prev) return;
    editCopiesRef.current = next;
    setEditCopiesBySession(next);
  }, []);
  const activeEditCopy = editCopiesBySession[activeDraftKey] ?? null;
  const editingMessageMeta = activeEditCopy
    ? { entryId: activeEditCopy.entryId, preview: activeEditCopy.preview }
    : null;
  const [rawInputText, setRawInputText] = useComposerText(activeDraftSessionId);
  const rawReplyQuotes = useComposerQuotes(activeDraftSessionId);
  const rawTruncatedFromLength = useComposerTruncatedFromLength(activeDraftSessionId);
  const inputText = activeEditCopy ? activeEditCopy.text : rawInputText;
  const replyQuotes = activeEditCopy ? activeEditCopy.quotes : rawReplyQuotes;
  const attachments = activeEditCopy ? activeEditCopy.attachments : rawAttachments;
  const selectedSkillId = activeEditCopy ? activeEditCopy.skillId : rawSelectedSkillId;
  const truncatedFromLength = activeEditCopy ? null : rawTruncatedFromLength;
  const setInputText = useCallback(
    (next: string) => {
      const key = draftKeyForSession(activeSessionIdRef.current);
      if (editCopiesRef.current[key]) {
        commitEditCopies((prev) => updateMessageEditCopy(prev, key, (copy) => ({ ...copy, text: next })));
        return;
      }
      setRawInputText(next);
    },
    [commitEditCopies, setRawInputText],
  );
  const setSelectedSkillId = useCallback(
    (skillId: string | null) => {
      const key = draftKeyForSession(activeSessionIdRef.current);
      if (editCopiesRef.current[key]) {
        commitEditCopies((prev) => updateMessageEditCopy(prev, key, (copy) => ({ ...copy, skillId })));
        return;
      }
      rawSetSelectedSkillId(skillId);
    },
    [commitEditCopies, rawSetSelectedSkillId],
  );
  const removeAttachment = useCallback(
    (id: string) => {
      const key = draftKeyForSession(activeSessionIdRef.current);
      if (editCopiesRef.current[key]) {
        commitEditCopies((prev) =>
          updateMessageEditCopy(prev, key, (copy) => {
            const target = copy.attachments.find((att) => att.id === id);
            if (target?.previewUrl) revokeAttachmentPreviewUrl(target.previewUrl);
            return { ...copy, attachments: copy.attachments.filter((att) => att.id !== id) };
          }),
        );
        return;
      }
      rawRemoveAttachment(id);
    },
    [commitEditCopies, rawRemoveAttachment],
  );
  const retryAttachment = useCallback(
    async (id: string) => {
      const key = draftKeyForSession(activeSessionIdRef.current);
      if (editCopiesRef.current[key]) return;
      await rawRetryAttachment(id);
    },
    [rawRetryAttachment],
  );
  const clearQuotesForActiveView = useCallback(() => {
    const key = draftKeyForSession(activeSessionIdRef.current);
    if (editCopiesRef.current[key]) {
      commitEditCopies((prev) => updateMessageEditCopy(prev, key, (copy) => ({ ...copy, quotes: [] })));
      return;
    }
    composerTextStore.setQuotes(key, []);
  }, [commitEditCopies]);
  const hasReplyQuotes = replyQuotes.length > 0;
  const hasComposerContent = Boolean(inputText.trim() || hasReplyQuotes || attachments.length > 0);
  const composerBudget = useMemo(
    () => evaluateComposerBudget(inputText, replyQuotes, undefined, truncatedFromLength),
    [inputText, replyQuotes, truncatedFromLength],
  );
  const [pendingLongTextConvert, setPendingLongTextConvert] = useState<LongTextAttachmentConversion | null>(null);
  const [convertingLongText, setConvertingLongText] = useState(false);
  const convertingLongTextRef = useRef(false);
  const [, setConvertRegistryVersion] = useState(0);
  useEffect(() => {
    setPendingLongTextConvert(null);
  }, [activeDraftSessionId]);
  useEffect(() => {
    // 预览后用户若继续编辑正文，立即使旧快照失效；仅当正文变化或附件移除时才清理转换复用记录（切换会话绝不清理，H05）。
    if (pendingLongTextConvert && pendingLongTextConvert.content !== inputText) {
      setPendingLongTextConvert(null);
    }
    if (longTextConvertRegistry.pruneIfStale(activeDraftKey, inputText, attachments)) {
      setConvertRegistryVersion((v) => v + 1);
    }
  }, [pendingLongTextConvert, inputText, activeDraftKey, attachments]);
  const reusableConverted = !activeEditCopy
    ? longTextConvertRegistry.findReusable(activeDraftKey, inputText, attachments)
    : null;
  const serverImageIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of chatEntries) {
      for (const attachment of entry.attachments ?? []) {
        if (attachment.kind === "image" && isServerAttachmentId(attachment.id)) ids.add(attachment.id);
      }
    }
    for (const attachment of attachments) {
      if (attachment.kind === "image" && isServerAttachmentId(attachment.id)) ids.add(attachment.id);
    }
    return [...ids];
  }, [chatEntries, attachments]);
  const attachmentImageUrls = useAttachmentPreviewUrls(activeSession?.id, serverImageIds);
  const { openSession, opening } = useOpenSession(activeDraftSessionId);
  const [botTask, setBotTask] = useState<{ sessionId: string; taskId: string } | null>(null);
  const boundBot = activeSession?.botId ? {
    id: activeSession.botId,
    workspaceId: activeSession.workspaceId,
    name: activeSession.botName ?? activeSession.botId,
    avatar: activeSession.botAvatar,
    purpose: activeSession.botPurpose,
    kind: activeSession.botKind,
  } : null;
  const botAuthor = useMemo(
    () => (boundBot ? { id: boundBot.id, name: boundBot.name, avatar: boundBot.avatar } : undefined),
    [boundBot?.id, boundBot?.name, boundBot?.avatar],
  );
  const openBotPageTab = useCallback((tab?: "overview" | "chats" | "runs" | "memories" | "config") => {
    if (!boundBot) return;
    rememberBotFocus(boundBot.id, tab);
    window.dispatchEvent(new CustomEvent("creaone:open-bot", { detail: { botId: boundBot.id, tab } }));
    setMainView("bots");
  }, [boundBot?.id, setMainView]);
  const boundBotTaskId = botTask && botTask.sessionId === activeSession?.id ? botTask.taskId : null;
  const readOnlyBot = activeSession?.botPermissionCap === "read_only";
  const [replyTarget, setReplyTarget] = useState<{
    messageId: string; role: "user" | "assistant"; excerpt: string;
  } | null>(null);
  const [plusPopoverOpen, setPlusPopoverOpen] = useState(false);
  const [browsingHarnessId, setBrowsingHarnessId] = useState<string>(activeHarness);

  useEffect(() => { setReplyTarget(null); }, [activeSession?.id]);

  useEffect(() => {
    setBotTask(null);
    if (!activeSession?.botId) return;
    const { id, botId } = activeSession;
    let cancelled = false;
    void apiClient.executionRuns({ sessionId: id, limit: 10 }).then(page => {
      const taskId = page.items.find(run => run.taskId && run.botId === botId && run.sessionId === id)?.taskId;
      if (!cancelled && taskId) setBotTask({ sessionId: id, taskId });
    }).catch(() => { /* 关联任务查询失败不影响会话身份。 */ });
    return () => { cancelled = true; };
  }, [activeSession?.id, activeSession?.botId]);

  const botPanelCollapsedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!boundBot || !activeSession?.id || botPanelCollapsedFor.current === activeSession.id) return;
    botPanelCollapsedFor.current = activeSession.id;
    if (!rightCollapsed) toggleRightPanel();
    // 仅在进入 Bot 会话时默认收起一次，之后再手动展开不被打断。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSession?.botId, activeSession?.id]);

  const [sessionHandoffOptions, setSessionHandoffOptions] = useState<SessionHandoffOption[] | null>(null);
  const [permPopoverOpen, setPermPopoverOpen] = useState(false);
  const [pendingFullConfirm, setPendingFullConfirm] = useState(false);
  useLayoutEffect(() => {
    setPendingFullConfirm(false);
    setPermPopoverOpen(false);
  }, [activeDraftSessionId, readOnlyBot]);
  // 输入框的自主协同模式：按会话记忆最近一次选择，未选择时跟随设置默认值。
  const [collabChoice, setCollabChoice] = useState<CollaborationMode | undefined>(() =>
    activeDraftSessionId ? readCollaborationModes()[activeDraftSessionId] : undefined
  );
  const collabCarryOverRef = useRef(false);
  const collabSessionRef = useRef<string | null>(activeDraftSessionId);
  useEffect(() => {
    if (collabSessionRef.current === activeDraftSessionId) return;
    const fromDraft = collabSessionRef.current === null;
    collabSessionRef.current = activeDraftSessionId;
    // 首条消息创建了新会话：草稿期选择的模式随之写入新会话，之后切换会话则读取各自的记忆。
    if (fromDraft && activeDraftSessionId && collabCarryOverRef.current && collabChoice) {
      rememberCollaborationMode(localStorage, activeDraftSessionId, collabChoice);
    } else {
      setCollabChoice(activeDraftSessionId ? readCollaborationModes()[activeDraftSessionId] : undefined);
    }
    collabCarryOverRef.current = false;
  }, [activeDraftSessionId, collabChoice]);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [stoppingAndSending, setStoppingAndSending] = useState(false);
  const [modelSearchQuery, setModelSearchQuery] = useState("");
  const [agentModelConnections, setAgentModelConnections] = useState<PublicAgentModelConnection[]>([]);

  useEffect(() => {
    if (!modelPopoverOpen) return;
    setBrowsingHarnessId(activeHarness);
  }, [modelPopoverOpen, activeHarness]);

  useEffect(() => {
    if (!modelPopoverOpen || browsingHarnessId === "creaone-native") return;
    void apiClient.listAgentModelConnections().then(setAgentModelConnections).catch(() => {});
  }, [modelPopoverOpen, browsingHarnessId]);
  const [slashSubView, setSlashSubView] = useState<"skill" | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashManualOpen, setSlashManualOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const slashListRef = useRef<HTMLDivElement | null>(null);
  const [sending, setSending] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [lightboxState, setLightboxState] = useState<{
    images: LightboxImageItem[];
    initialIndex: number;
  } | null>(null);
  const [docViewer, setDocViewer] = useState<{ title: string; content: string } | null>(null);
  // 文档侧边栏可拖拽调宽并记忆
  const [docViewerWidth, setDocViewerWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("creaone.docViewer.width"));
      if (Number.isFinite(saved) && saved >= 420 && saved <= 1200) return saved;
    } catch { /* 忽略存储读取失败 */ }
    return 760;
  });
  const docResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => docResizeCleanupRef.current?.(), []);
  const handleDocViewerResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    docResizeCleanupRef.current?.();
    const startX = e.clientX;
    const startWidth = docViewerWidth;
    const onMove = (ev: PointerEvent) => {
      // 抽屉在右侧：左缘向左拖（clientX 变小）应加宽
      const next = Math.min(1200, Math.max(420, startWidth + (startX - ev.clientX)));
      setDocViewerWidth(next);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (docResizeCleanupRef.current === cleanup) docResizeCleanupRef.current = null;
    };
    const onUp = () => {
      cleanup();
      setDocViewerWidth((w) => {
        try { localStorage.setItem("creaone.docViewer.width", String(w)); } catch { /* 忽略存储写入失败 */ }
        return w;
      });
    };
    docResizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };
  const [copiedUserEntryId, setCopiedUserEntryId] = useState<string | null>(null);
  const [orchestrateBarOpen, setOrchestrateBarOpen] = useState(false);
  const collaborationMode = resolveComposerCollaborationMode(collabChoice, orchestrationProfile.autonomous?.defaultMode);
  const collabMeta = resolveCollaborationModeMeta(collaborationMode);
  // 打开固定编排栏或任务发送中时弱化禁用，避免与 /orchestrate 的概念冲突。
  const collabDisabled = orchestrateBarOpen || isStreaming || sending;
  // 主 Agent 已结束而后台 Worker 仍在运行：计数取自服务端任务记录，不由前端自行推测。
  const backgroundWorkers = useMemo(
    () => resolveBackgroundWorkerState(sessionTasks, !isStreaming),
    [sessionTasks, isStreaming]
  );
  const [compactConfirmOpen, setCompactConfirmOpen] = useState(false);
  const [orchestrateMode, setOrchestrateMode] = useState<WorkflowRunMode>("full");
  const [orchestrating, setOrchestrating] = useState(false);
  const [guiding, setGuiding] = useState(false);
  const [preflightBlocker, setPreflightBlocker] = useState<{
    prompt: string;
    mode: WorkflowRunMode;
    result: OrchestrationPreflightResult;
  } | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);

  const hasAttachments = attachments.length > 0;
  const hasUploadingAttachments = useMemo(
    () => attachments.some((item) => item.status === "uploading"),
    [attachments]
  );
  const hasFailedAttachments = useMemo(
    () => attachments.some((item) => item.status === "failed"),
    [attachments]
  );

  const resolveAttachmentImageUrl = useCallback(
    (sessionId: string, attachmentId: string) =>
      sessionId === activeSession?.id ? attachmentImageUrls[attachmentId] ?? "" : "",
    [activeSession?.id, attachmentImageUrls]
  );

  const handleOpenLightbox = useCallback((images: LightboxImageItem[], initialIndex: number) => {
    if (images.length === 0) return;
    setLightboxState({ images, initialIndex });
  }, []);

  const handlePreviewDraftImage = useCallback(
    (target: DraftAttachment) => {
      const readyImages: LightboxImageItem[] = [];
      let targetIdx = 0;
      for (const item of attachments) {
        if (item.kind !== "image" || item.status !== "ready") continue;
        const src =
          item.previewUrl ||
          (activeSession?.id && isServerAttachmentId(item.id)
            ? attachmentImageUrls[item.id] ?? ""
            : "");
        if (!src) continue;
        if (item.id === target.id) {
          targetIdx = readyImages.length;
        }
        readyImages.push({
          id: item.id,
          src,
          name: item.name,
          size: item.size,
          width: item.width,
          height: item.height
        });
      }
      if (readyImages.length > 0) {
        setLightboxState({ images: readyImages, initialIndex: targetIdx });
      }
    },
    [activeSession?.id, attachmentImageUrls, attachments]
  );

  /** 将会话多 Agent 任务按 parentTurnId 归类，仅在 sessionTasks 变动时重建以稳定历史卡片引用。 */
  const { chronologicalTasks, tasksByTurnId } = useMemo(() => {
    const chronological = [...sessionTasks].sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
    );
    const grouped = new Map<string, AgentTaskRecord[]>();
    for (const task of chronological) {
      if (!task.parentTurnId) continue;
      const list = grouped.get(task.parentTurnId) ?? [];
      list.push(task);
      grouped.set(task.parentTurnId, list);
    }
    return { chronologicalTasks: chronological, tasksByTurnId: grouped };
  }, [sessionTasks]);

  const taskContext = useMemo(() => ({
    progress: taskProgress,
    waiting: new Map(pendingApprovals.flatMap(item => item.applicants?.map(a => [a.taskId, a.requestedAt] as const) ?? [])),
    stages: new Map(sessionWorkflows.flatMap(run => run.stages.flatMap(stage =>
      stage.taskId ? [[stage.taskId, stage] as const] : [])))
  }), [taskProgress, pendingApprovals, sessionWorkflows]);

  /** 未挂到当前可见对话轮次上的会话级任务 */
  const orphanTasks = useMemo(() => {
    const turnIds = new Set<string>();
    for (const entry of chatEntries) {
      if (entry.role === "assistant" && entry.turnId) {
        turnIds.add(entry.turnId);
      }
    }
    const orphans: AgentTaskRecord[] = [];
    for (const task of chronologicalTasks) {
      if (task.parentTurnId && turnIds.has(task.parentTurnId)) continue;
      if (isAgentTaskActive(task.status) || !(Date.parse(task.createdAt) < historyStart)) {
        orphans.push(task);
      }
    }
    return orphans;
  }, [chronologicalTasks, chatEntries, historyStart]);

  /** 未挂到任何对话轮次上的会话级孤立审批（例如编排流水线 Worker 触发的审批） */
  const orphanApprovals = useMemo<PendingApprovalRecord[]>(
    () => collectOrphanPendingApprovals(pendingApprovals, chatEntries),
    [chatEntries, pendingApprovals]
  );

  /** 单一审批停靠区：所有可提交的待确认审批（含孤立编排审批）只在输入区上方挂载一次 */
  const dockApprovals = useMemo(
    () => collectDockApprovals(pendingApprovals, resolvingApprovalIds),
    [pendingApprovals, resolvingApprovalIds]
  );
  const dockApprovalIds = useMemo(
    () => new Set(dockApprovals.map(item => item.approvalId)),
    [dockApprovals]
  );
  const [dockIndex, setDockIndex] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  const approvalDockRef = useRef<HTMLDivElement | null>(null);
  const prevDockIdsRef = useRef<string[]>([]);

  useEffect(() => {
    setDockIndex(prev => clampApprovalIndex(prev, dockApprovals.length));
  }, [dockApprovals.length]);

  // 当前卡片被处理后：保留原位置指向下一项（clampApprovalIndex 已保证不越界），不自动跳到无关会话
  useEffect(() => {
    const prevIds = prevDockIdsRef.current;
    prevDockIdsRef.current = dockApprovals.map(item => item.approvalId);
    if (prevIds.length > 0 && dockApprovals.length > 0) {
      setDockIndex(prev => clampApprovalIndex(prev, dockApprovals.length));
    }
  }, [dockApprovals]);

  const dockApprovalsRef = useRef(dockApprovals);
  dockApprovalsRef.current = dockApprovals;
  const pendingDockFocusRef = useRef<{ approvalId: string; attempts: number; timer: number | null }>({
    approvalId: "",
    attempts: 0,
    timer: null,
  });

  const focusDockApproval = useCallback((approvalId: string) => {
    const pending = pendingDockFocusRef.current;
    if (pending.timer !== null) window.clearTimeout(pending.timer);
    pending.approvalId = approvalId;
    pending.attempts = 0;

    const tick = () => {
      pending.timer = null;
      if (pending.approvalId !== approvalId) return;
      pending.attempts += 1;
      const list = dockApprovalsRef.current;
      const idx = list.findIndex(item => item.approvalId === approvalId);
      if (idx >= 0) setDockIndex(idx);
      const card = document.getElementById(`approval-${approvalId}`);
      if (card && idx >= 0) {
        // 矮窗口下主区域连续滚动，确保定位卡片而不是只滚动内部容器
        card.scrollIntoView({ block: "center", behavior: "smooth" });
        card.focus({ preventScroll: true });
        pending.approvalId = "";
        return;
      }
      if (pending.attempts < 30) pending.timer = window.setTimeout(tick, 100);
      else pending.approvalId = "";
    };
    tick();
    return true;
  }, []);

  useEffect(() => () => {
    const pending = pendingDockFocusRef.current;
    if (pending.timer !== null) window.clearTimeout(pending.timer);
  }, []);

  useEffect(() => {
    const onLocate = (event: Event) => {
      const approvalId = (event as CustomEvent<{ approvalId?: string }>).detail?.approvalId;
      if (approvalId) focusDockApproval(approvalId);
    };
    const onCancel = () => {
      const pending = pendingDockFocusRef.current;
      pending.approvalId = "";
      if (pending.timer !== null) {
        window.clearTimeout(pending.timer);
        pending.timer = null;
      }
    };
    window.addEventListener(LOCATE_DOCK_APPROVAL_EVENT, onLocate);
    window.addEventListener(CANCEL_DOCK_APPROVAL_FOCUS_EVENT, onCancel);
    return () => {
      window.removeEventListener(LOCATE_DOCK_APPROVAL_EVENT, onLocate);
      window.removeEventListener(CANCEL_DOCK_APPROVAL_FOCUS_EVENT, onCancel);
    };
  }, [focusDockApproval]);

  const handleResolveDockApproval = useCallback(async (
    approvalId: string,
    decision: "allow_once" | "allow_session" | "reject",
    reason?: string
  ) => {
    if (approvalLoadState !== "ready") {
      pushToast("正在核对审批状态，请重新检查完成后再确认", "info");
      return;
    }
    const resolved = await resolveApproval(approvalId, decision, reason);
    if (!resolved) {
      if (approvalLoadStateRefForAnnouncement.current !== "ready") return;
      setAnnouncement("提交未完成，正在核对状态；若审批仍在列表中可再次手动提交");
      return;
    }
    setAnnouncement(
      resolved === "expired"
        ? "该审批已超时或结束，已更新状态"
        : resolved === "reject"
          ? "已拒绝本次操作"
          : resolved === "allow_session"
            ? "已在本会话放行，后续执行以工具结果为准"
            : "已允许本次，后续执行以工具结果为准"
    );
  }, [approvalLoadState, pushToast, resolveApproval]);
  const approvalLoadStateRefForAnnouncement = useRef(approvalLoadState);
  approvalLoadStateRefForAnnouncement.current = approvalLoadState;

  const safeDockIndex = clampApprovalIndex(dockIndex, dockApprovals.length);
  const currentDockApproval = dockApprovals[safeDockIndex];
  const dockPositionLabel = dockApprovals.length > 1
    ? `第 ${safeDockIndex + 1}/${dockApprovals.length} 项`
    : undefined;

  const turnEvidenceByTurnId = useMemo(() => {
    const map = new Map<string, { summary: ReturnType<typeof summarizeTurnEvidence>; tableTitle?: string }>();
    const turnIds = new Set<string>();
    for (const entry of chatEntries) if (entry.role === "assistant" && entry.turnId) turnIds.add(entry.turnId);
    for (const turnId of turnIds) {
      const summary = summarizeTurnEvidence(turnId, diffTimeline.groups, tablePreviewTurnIds);
      if (!summary.diffFileCount && !summary.worktreeFileCount && !summary.tableCount) continue;
      const firstTableIndex = tablePreviewTurnIds.findIndex(id => id === turnId);
      map.set(turnId, {
        summary,
        tableTitle: firstTableIndex >= 0 ? tablePreviews[firstTableIndex]?.title : undefined,
      });
    }
    return map;
  }, [chatEntries, diffTimeline.groups, tablePreviewTurnIds, tablePreviews]);
  const turnEvidenceByEntryId = useMemo(() => {
    const map = new Map<string, { summary: ReturnType<typeof summarizeTurnEvidence>; tableTitle?: string }>();
    for (const entry of chatEntries) {
      if (entry.role === "assistant" && entry.turnId) {
        const item = turnEvidenceByTurnId.get(entry.turnId);
        if (item) map.set(entry.id, item);
      }
    }
    return map;
  }, [chatEntries, turnEvidenceByTurnId]);

  /** 将普通对话条目与多 Agent 闭环流水线卡片按时间顺序穿插归并展示 */
  const timelineItems = useMemo(() => {
    const items: Array<
      | { kind: "entry"; key: string; ts: number; order: number; entry: ChatEntry }
      | { kind: "workflow"; key: string; ts: number; order: number; run: WorkflowRun }
    > = [];

    const timestamps = timelineTimestamps(chatEntries);
    chatEntries.forEach((entry, idx) => {
      items.push({
        kind: "entry",
        key: `entry-${entry.id}`,
        ts: timestamps[idx],
        order: idx,
        entry
      });
    });

    const sortedRuns = sortWorkflowRunsForTimeline(
      filterWorkflowRunsBySession(sessionWorkflows, activeSession?.id ?? null)
    );
    sortedRuns.forEach((run, idx) => {
      const parsed = run.createdAt ? Date.parse(run.createdAt) : Number.NaN;
      if (parsed < historyStart && !isWorkflowRunActive(run.status)) return;
      items.push({
        kind: "workflow",
        key: `wf-${run.id}`,
        ts: Number.isNaN(parsed) ? 1e15 + idx : parsed,
        order: 100000 + idx,
        run
      });
    });

    items.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.order - b.order));
    return items;
  }, [chatEntries, sessionWorkflows, activeSession?.id, historyStart]);

  const timelineBlocks = useMemo(() => {
    const starts = new Set([...history.pages, liveEntries].map(page => page[0]?.id));
    const blocks: { key: string; items: typeof timelineItems; pinned: boolean }[] = [];
    for (const item of timelineItems) {
      if (!blocks.length || (item.kind === "entry" && starts.has(item.entry.id))) {
        blocks.push({ key: item.key, items: [], pinned: false });
      }
      const block = blocks[blocks.length - 1];
      block.items.push(item);
      if (item.kind === "workflow" ? isWorkflowRunActive(item.run.status)
        : item.entry.isStreaming || item.entry.approvals.some(a => a.status === "pending")) block.pinned = true;
    }
    return blocks;
  }, [timelineItems, history.pages, liveEntries]);

  const handleOpenTaskDiffPanel = useCallback(() => {
    if (rightCollapsed) {
      toggleRightPanel();
    }
    closeDeliverable();
    setRightTab("diff");
  }, [rightCollapsed, toggleRightPanel, closeDeliverable, setRightTab]);

  /** 链接打开失败的统一提示；引用保持稳定，历史消息卡片才能跳过重渲染 */
  const handleLinkError = useCallback((message: string) => pushToast(message, "error"), [pushToast]);

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const plusPopoverWrapRef = useRef<HTMLDivElement | null>(null);
  const permPopoverWrapRef = useRef<HTMLDivElement | null>(null);
  const modelPopoverWrapRef = useRef<HTMLDivElement | null>(null);
  const moreMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const modelSearchInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  /** 把 Agent 回复选区加入当前视图（独立编辑副本或普通草稿）的引用卡片，并聚焦输入框继续写追问。 */
  const quoteReplyToComposer = useCallback((selectedText: string) => {
    const sessionId = activeDraftSessionId;
    const key = draftKeyForSession(sessionId);
    const activeCopy = editCopiesRef.current[key];
    const currentText = activeCopy ? activeCopy.text : composerTextStore.getText(key);
    const currentQuotes = activeCopy ? activeCopy.quotes : composerTextStore.getQuotes(key);
    const fit = fitComposerReplyQuote(currentText, currentQuotes, selectedText);
    if (!fit.inserted) {
      if (fit.reason === "quote-limit") {
        pushToast("一条消息最多引用 4 段回复，可先移除一条再添加", "info");
      } else if (fit.reason === "empty") {
        pushToast("没有可引用的选区内容", "info");
      } else {
        pushToast("当前草稿接近 20,000 字上限，未加入回复引用", "error");
      }
      return;
    }
    const newQuote = {
      id: createReplyQuoteId(),
      text: fit.text,
      truncated: fit.truncated
    };
    if (activeCopy) {
      commitEditCopies((prev) =>
        updateMessageEditCopy(prev, key, (copy) => ({ ...copy, quotes: [...copy.quotes, newQuote] })),
      );
    } else if (!composerTextStore.addQuote(key, newQuote)) {
      pushToast("未加入回复引用，请重试", "error");
      return;
    }
    pushToast(
      fit.truncated
        ? "已加入引用卡片（内容已按长度截断），可继续输入追问"
        : "已加入引用卡片，可继续输入追问"
    );
    window.requestAnimationFrame(() => {
      if (visibleSession.current !== sessionId) return;
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(currentText.length, currentText.length);
      textarea.scrollTop = textarea.scrollHeight;
    });
  }, [activeDraftSessionId, pushToast]);

  const removeReplyQuote = useCallback((quoteId: string) => {
    const key = draftKeyForSession(activeDraftSessionId);
    if (editCopiesRef.current[key]) {
      commitEditCopies((prev) =>
        updateMessageEditCopy(prev, key, (copy) => ({
          ...copy,
          quotes: copy.quotes.filter((quote) => quote.id !== quoteId),
        })),
      );
      window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
      return;
    }
    if (composerTextStore.removeQuote(key, quoteId)) {
      window.requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
    }
  }, [activeDraftSessionId, commitEditCopies]);

  /** H03：切换会话时保留各会话的历史消息编辑副本与取消入口，不再清空原稿备份。 */
  useEffect(() => {
    setCopiedUserEntryId(null);
    setPreflightBlocker(null);
    setPendingFullConfirm(false);
    setPermPopoverOpen(false);
    setSlashManualOpen(false);
  }, [activeSession?.id]);

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
    };
  }, []);

  /** 仅当用户停留在底部附近时才自动跟随新消息；用户上滚查看历史时不被强制拉回底部 */
  const chatStickToBottomRef = useRef(true);
  const chatPrevSessionRef = useRef<string | undefined>(undefined);
  const chatScrollBySessionRef = useRef(new Map<string, StoredChatScroll>());
  const trayRestoreAttemptedRef = useRef<string | null>(null);
  const pendingFollowRafRef = useRef<number | null>(null);
  const lastObservedScrollTopRef = useRef(0);
  const expectedProgrammaticTopRef = useRef<number | null>(null);
  const [historyJumps, setHistoryJumps] = useState<"hidden" | "latest" | "both">("hidden");
  const cancelPendingFollow = useCallback(() => {
    if (pendingFollowRafRef.current !== null) {
      window.cancelAnimationFrame(pendingFollowRafRef.current);
      pendingFollowRafRef.current = null;
    }
  }, []);
  const alignChatToBottom = useCallback((el: HTMLDivElement) => {
    if (el.hidden || loadingSessionMessages || !chatStickToBottomRef.current) return;
    const target = computeBottomScrollTarget(el.scrollHeight, el.clientHeight, el.scrollTop);
    if (target === null) return;
    expectedProgrammaticTopRef.current = target;
    el.scrollTop = target;
    lastObservedScrollTopRef.current = el.scrollTop;
  }, [loadingSessionMessages]);
  useEffect(() => () => cancelPendingFollow(), [cancelPendingFollow]);
  const [jumpId, setJumpId] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!jumpId) return;
    const target = chatScrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(jumpId)}"]`);
    if (target) {
      chatStickToBottomRef.current = false;
      target.tabIndex = -1;
      target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "start" });
      if (activeSession?.id) {
        chatScrollBySessionRef.current.set(activeSession.id, captureChatScroll(activeSession.id, chatScrollRef.current!));
      }
    }
    setJumpId(null);
  }, [jumpId]);
  const anchor = useRef<{ node: HTMLElement; top: number } | null>(null);
  const requestEarlier = () => {
    const node = chatScrollRef.current?.querySelector<HTMLElement>(".history-block");
    if (!node || history.loading || anchor.current) return;
    anchor.current = { node, top: node.getBoundingClientRect().top };
    chatStickToBottomRef.current = false;
    void loadEarlier();
  };
  useLayoutEffect(() => {
    if (history.loading) return;
    const previous = anchor.current;
    anchor.current = null;
    const el = chatScrollRef.current;
    if (previous && el?.contains(previous.node)) {
      el.scrollTop += previous.node.getBoundingClientRect().top - previous.top;
    }
  }, [history]);

  const followStream = useCallback(() => {
    if (loadingSessionMessages || !chatStickToBottomRef.current) return;
    if (pendingFollowRafRef.current !== null) return;
    pendingFollowRafRef.current = window.requestAnimationFrame(() => {
      pendingFollowRafRef.current = null;
      const el = chatScrollRef.current;
      if (el && chatStickToBottomRef.current) alignChatToBottom(el);
    });
  }, [loadingSessionMessages, alignChatToBottom]);

  // 开合右栏、调整窗口或输入框高度后重新测量。用户上翻时不抢滚动位置。
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (el.hidden || loadingSessionMessages) return;
      if (chatStickToBottomRef.current) followStream();
      if (shouldFollowChatBottom(el.scrollHeight - el.clientHeight - el.scrollTop)) {
        setHistoryJumps("hidden");
        chatStickToBottomRef.current = true;
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [followStream, loadingSessionMessages]);

  const handleChatScroll = () => {
    const el = chatScrollRef.current;
    if (!el || !shouldCaptureChatScroll(loadingSessionMessages)) return;
    const decision = resolveScrollEventState({
      prevScrollTop: lastObservedScrollTopRef.current,
      nextScrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      expectedProgrammaticTop: expectedProgrammaticTopRef.current,
      prevStickToBottom: chatStickToBottomRef.current,
    });
    if (decision.consumedProgrammatic) {
      expectedProgrammaticTopRef.current = null;
    } else if (!decision.stickToBottom) {
      expectedProgrammaticTopRef.current = null;
      cancelPendingFollow();
    }
    chatStickToBottomRef.current = decision.stickToBottom;
    lastObservedScrollTopRef.current = el.scrollTop;
    if (activeSession?.id) {
      chatScrollBySessionRef.current.set(activeSession.id, captureChatScroll(activeSession.id, el));
    }
    setHistoryJumps(prev => (prev === decision.historyJumps ? prev : decision.historyJumps));
  };
  const jumpInHistory = (toLatest: boolean) => {
    const el = chatScrollRef.current;
    if (!el) return;
    cancelPendingFollow();
    const top = toLatest ? Math.max(0, el.scrollHeight - el.clientHeight) : 0;
    const smooth = !isStreaming && Math.abs(top - el.scrollTop) <= el.clientHeight * 4 &&
      document.documentElement.dataset.reducedMotion !== "on";
    chatStickToBottomRef.current = toLatest;
    expectedProgrammaticTopRef.current = toLatest && !smooth ? top : null;
    if (activeSession?.id) {
      chatScrollBySessionRef.current.set(activeSession.id, {
        sessionId: activeSession.id,
        atBottom: toLatest,
        offset: 0,
        scrollTop: top
      });
    }
    el.scrollTo({ top, behavior: smooth ? "smooth" : "instant" });
    if (!smooth) lastObservedScrollTopRef.current = el.scrollTop;
  };
  useEffect(() => {
    return window.creaoneHost?.onTraySleepPrepare?.(() => {
      const el = chatScrollRef.current;
      const sessionId = activeSession?.id;
      if (!el || !sessionId) return;
      patchTraySnapshot({ scroll: captureChatScroll(sessionId, el) });
    });
  }, [activeSession?.id]);
  useLayoutEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    const sessionChanged = chatPrevSessionRef.current !== activeSession?.id;
    const action = resolveFollowOnNewContent({
      sessionChanged,
      loadingSessionMessages,
      stickToBottom: chatStickToBottomRef.current
    });
    if (action === "skip") return;
    chatPrevSessionRef.current = activeSession?.id;
    if (sessionChanged && activeSession?.id) {
      cancelPendingFollow();
      const saved = chatScrollBySessionRef.current.get(activeSession.id);
      if (saved) {
        restoreChatScroll(el, saved);
        chatStickToBottomRef.current = saved.atBottom;
        lastObservedScrollTopRef.current = el.scrollTop;
        expectedProgrammaticTopRef.current = saved.atBottom ? el.scrollTop : null;
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        const nextJumps = shouldFollowChatBottom(gap) ? "hidden" : el.scrollTop > el.clientHeight ? "both" : "latest";
        setHistoryJumps(prev => (prev === nextJumps ? prev : nextJumps));
        return;
      }
    }
    if (activeSession?.id && trayRestoreAttemptedRef.current !== activeSession.id) {
      const snapshot = readTraySnapshot();
      trayRestoreAttemptedRef.current = activeSession.id;
      if (snapshot?.scroll?.sessionId === activeSession.id) {
        cancelPendingFollow();
        restoreChatScroll(el, snapshot.scroll);
        chatStickToBottomRef.current = snapshot.scroll.atBottom;
        lastObservedScrollTopRef.current = el.scrollTop;
        expectedProgrammaticTopRef.current = snapshot.scroll.atBottom ? el.scrollTop : null;
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        const nextJumps = shouldFollowChatBottom(gap) ? "hidden" : el.scrollTop > el.clientHeight ? "both" : "latest";
        setHistoryJumps(prev => (prev === nextJumps ? prev : nextJumps));
        clearTraySnapshot();
        return;
      }
    }
    if (action === "reset-bottom") {
      chatStickToBottomRef.current = true;
      setHistoryJumps(prev => (prev === "hidden" ? prev : "hidden"));
    }
    if (action === "follow-bottom" || action === "reset-bottom") {
      cancelPendingFollow();
      alignChatToBottom(el);
    }
  }, [liveEntries, sessionWorkflows, activeSession?.id, loadingSessionMessages, cancelPendingFollow, alignChatToBottom]);

  /** 点击外部关闭场景、引擎、权限与模型选择气泡 */
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (plusPopoverWrapRef.current && !plusPopoverWrapRef.current.contains(target)) {
        setPlusPopoverOpen(false);
      }
      if (permPopoverWrapRef.current && !permPopoverWrapRef.current.contains(target)) {
        setPermPopoverOpen(false);
        setPendingFullConfirm(false);
      }
      if (modelPopoverWrapRef.current && !modelPopoverWrapRef.current.contains(target)) {
        setModelPopoverOpen(false);
      }
      if (moreMenuWrapRef.current && !moreMenuWrapRef.current.contains(target)) {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener("click", handleClickOutside);
    return () => document.removeEventListener("click", handleClickOutside);
  }, []);

  /** 打开双栏引擎/模型菜单时读取当前会话各目标引擎的真实交接模式。 */
  useEffect(() => {
    if (!modelPopoverOpen || !activeSession?.id) return;
    let cancelled = false;
    apiClient.listSessionHandoffOptions(activeSession.id).then((options) => {
      if (!cancelled) setSessionHandoffOptions(options);
    }).catch(() => {
      if (!cancelled) setSessionHandoffOptions(null);
    });
    return () => {
      cancelled = true;
    };
  }, [modelPopoverOpen, activeSession?.id]);

  useEffect(() => {
    setSessionHandoffOptions(null);
  }, [activeSession?.id]);

  /** 打开模型选择器时自动聚焦搜索框 */
  useEffect(() => {
    if (modelPopoverOpen) {
      window.setTimeout(() => {
        modelSearchInputRef.current?.focus();
      }, 20);
    } else {
      setModelSearchQuery("");
    }
  }, [modelPopoverOpen]);

  const activeSceneMeta = useMemo(
    () => resolveSceneMeta(activeScene, scenes),
    [activeScene, scenes]
  );

  const activePermMeta = useMemo(
    () => resolvePermissionModeMeta(activePermissionMode),
    [activePermissionMode]
  );

  const activeHarnessMeta = useMemo(
    () => resolveHarnessDisplayMeta(activeHarness, harnesses),
    [activeHarness, harnesses]
  );
  const sessionHandoffMap = useMemo(
    () => new Map((sessionHandoffOptions ?? []).map((item) => [item.harnessId, item.mode])),
    [sessionHandoffOptions]
  );
  const harnessChoiceGroups = useMemo(
    () => groupHarnessChoices(harnesses, activeHarness, sessionHandoffOptions),
    [activeHarness, harnesses, sessionHandoffOptions]
  );

  const showPersonalHarnessHint = useMemo(
    () => shouldShowPersonalHarnessHint(activeWorkspace?.kind, activeHarness, harnesses),
    [activeWorkspace?.kind, activeHarness, harnesses]
  );

  const selectedSharedConnection = useMemo(
    () => agentModelConnections.find(connection => connection.id === selectedHarnessProviderId) ?? null,
    [agentModelConnections, selectedHarnessProviderId]
  );

  const selectedExternalModelOption = useMemo(() => {
    if (activeHarness === "creaone-native") return null;
    const list = activeHarnessInfo.models ?? [];
    return list.find((m) => m.id === selectedHarnessModelId) ?? null;
  }, [activeHarness, activeHarnessInfo.models, selectedHarnessModelId]);

  const browsingHarnessInfo = useMemo(
    () => harnesses.find((h) => h.id === browsingHarnessId) ?? activeHarnessInfo,
    [harnesses, browsingHarnessId, activeHarnessInfo]
  );
  const browsingHarnessMeta = useMemo(
    () => resolveHarnessDisplayMeta(browsingHarnessId, harnesses),
    [browsingHarnessId, harnesses]
  );
  const browsingExternalModels = useMemo(() => {
    if (browsingHarnessId === "creaone-native") return [];
    const q = modelSearchQuery.trim().toLowerCase();
    const list = browsingHarnessInfo.models ?? [];
    if (!q) return list;
    return list.filter(
      (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)
    );
  }, [browsingHarnessId, browsingHarnessInfo.models, modelSearchQuery]);
  const browsingOpenCodeSharedVersionBlocked = browsingHarnessId === "opencode" &&
    Boolean(browsingHarnessInfo.version) &&
    !isSupportedOpenCodeSharedModelVersion(browsingHarnessInfo.version);
  const browsingOpenCodeSharedVersionError = browsingOpenCodeSharedVersionBlocked
    ? openCodeSharedModelVersionError(browsingHarnessInfo.version)
    : "";
  const browsingSharedConnections = useMemo(() => {
    if (browsingHarnessId === "creaone-native") return [];
    const q = modelSearchQuery.trim().toLowerCase();
    return agentModelConnections.filter(connection =>
      connection.supportedHarnesses.includes(browsingHarnessId) &&
      (!q || connection.name.toLowerCase().includes(q) || connection.providerName.toLowerCase().includes(q) ||
        connection.models.some(model => model.toLowerCase().includes(q)))
    ).map(connection => ({
      connection,
      models: connection.models.filter(model => !q || model.toLowerCase().includes(q) ||
        connection.name.toLowerCase().includes(q) || connection.providerName.toLowerCase().includes(q)),
    })).filter(item => item.models.length > 0);
  }, [browsingHarnessId, agentModelConnections, modelSearchQuery]);
  const selectedNativeModelMissing = activeHarness !== "creaone-native"
    && selectedHarnessModelSource === "native"
    && Boolean(selectedHarnessModelId)
    && activeHarnessInfo.models.length > 0
    && !activeHarnessInfo.models.some((model) => model.id === selectedHarnessModelId);
  const selectedSharedModelMissing = activeHarness !== "creaone-native"
    && selectedHarnessModelSource === "creaone"
    && Boolean(selectedHarnessModelId)
    && Boolean(selectedSharedConnection?.models.length)
    && !selectedSharedConnection?.models.includes(selectedHarnessModelId);

  /** 仅展示已启用且所属插件未停用/未隔离的 Skills */
  const enabledSkills = useMemo(
    () => filterEnabledChatSkills(skills, plugins),
    [skills, plugins]
  );

  const selectedSkill = useMemo(
    () => enabledSkills.find((s) => s.id === selectedSkillId) ?? null,
    [enabledSkills, selectedSkillId]
  );

  /** 聚合所有可用模型元数据（含 Magpie 路由组与带来源的上下文窗口解析结果） */
  const modelOptions = useMemo<ModelOptionMeta[]>(() => {
    const magpieMap = new Map(
      (magpieStatus?.models ?? []).map((item) => [item.id, item])
    );
    const items: ModelOptionMeta[] = [];
    for (const provider of models) {
      for (const m of provider.models) {
        items.push(
          resolveModelOptionMeta(
            provider,
            m,
            magpieMap,
            discoveredContextWindows,
            modelContextWindows,
            !modelContextWindowsLoaded
          )
        );
      }
    }
    return items;
  }, [models, magpieStatus, discoveredContextWindows, modelContextWindows, modelContextWindowsLoaded]);

  const selectedModelMeta = useMemo(
    () => modelOptions.find((m) => m.key === selectedModelKey) ?? modelOptions[0] ?? null,
    [modelOptions, selectedModelKey]
  );

  // 提示词润色状态机（独立于主对话流与草稿附带态，0px 高度变化）
  const polishModelKey =
    activeHarness === "creaone-native"
      ? `native:${selectedModelMeta?.providerId ?? ""}:${selectedModelMeta?.modelId ?? selectedModelKey}`
      : `${activeHarness}:${selectedHarnessModelSource ?? "default"}:${selectedHarnessProviderId ?? ""}:${selectedHarnessModelId ?? ""}`;
  const polish = useComposerPolish({
    sessionId: activeDraftSessionId,
    workspaceId: activeWorkspace?.id ?? null,
    activeHarness,
    nativeProviderId: selectedModelMeta?.providerId,
    nativeModelId: selectedModelMeta?.modelId,
    externalProviderId: selectedHarnessProviderId ?? undefined,
    externalModelId: selectedHarnessModelId ?? undefined,
    externalModelSource: selectedHarnessModelSource,
    modelKey: polishModelKey,
    inputText,
    setInputText,
    attachments,
    replyQuotes,
    selectedSkillId,
    pendingToolGroups,
    editingMessageActive: Boolean(editingMessageMeta),
    chatEntries,
    textareaRef,
    openSettings,
    disabled: runtimeStatus !== "online" || sessionInteractionBlocked || sending || orchestrating || guiding || stoppingAndSending
  });
  const hasSavedMagpieProvider = useMemo(
    () => models.some(isMagpieModelProvider),
    [models]
  );
  const showMagpie = shouldShowMagpie(magpieStatus, hasSavedMagpieProvider);

  /** 按搜索词过滤并按供应商分组的模型列表 */
  const groupedModelOptions = useMemo(() => {
    const q = modelSearchQuery.trim().toLowerCase();
    const filtered = q
      ? modelOptions.filter(
          (item) =>
            item.modelId.toLowerCase().includes(q) ||
            item.displayName.toLowerCase().includes(q) ||
            item.providerName.toLowerCase().includes(q) ||
            item.triggerLabel.toLowerCase().includes(q)
        )
      : modelOptions;

    const groups: Array<{ providerId: string; providerName: string; items: ModelOptionMeta[] }> = [];
    const groupMap = new Map<string, { providerId: string; providerName: string; items: ModelOptionMeta[] }>();
    for (const item of filtered) {
      let grp = groupMap.get(item.providerId);
      if (!grp) {
        grp = {
          providerId: item.providerId,
          providerName: item.providerName,
          items: []
        };
        groupMap.set(item.providerId, grp);
        groups.push(grp);
      }
      grp.items.push(item);
    }
    return groups;
  }, [modelOptions, modelSearchQuery]);

  /** 解析斜杠命令触发状态与过滤结果（支持 + 菜单手动打开并保留已有草稿） */
  const slashMenuState = useMemo(
    () => resolveSlashMenuState({ inputText, slashDismissed, slashManualOpen, slashSubView }),
    [inputText, slashDismissed, slashManualOpen, slashSubView]
  );
  const slashPopoverVisible = slashMenuState.visible;
  const inSkillSubView = slashMenuState.inSkillSubView;

  const filteredSlashCommands = useMemo(() => {
    if (!slashPopoverVisible || inSkillSubView) return [];
    const q = slashMenuState.commandQuery;
    if (!q) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.id.toLowerCase().includes(q) ||
        cmd.title.toLowerCase().includes(q) ||
        cmd.desc.toLowerCase().includes(q) ||
        cmd.keywords.some((kw) => kw.toLowerCase().includes(q))
    );
  }, [slashPopoverVisible, inSkillSubView, slashMenuState.commandQuery]);

  const filteredSlashSkills = useMemo(() => {
    if (!slashPopoverVisible || !inSkillSubView) return [];
    return filterSlashSkills(enabledSkills, scenes, slashMenuState.skillQuery);
  }, [slashPopoverVisible, inSkillSubView, slashMenuState.skillQuery, enabledSkills, scenes]);

  /** 一级斜杠菜单中直接列出的已启用 Skill（输入 /grill 等名称即可直达） */
  const directSlashSkills = useMemo(() => {
    if (!slashPopoverVisible || inSkillSubView) return [];
    return filterSlashSkills(enabledSkills, scenes, slashMenuState.commandQuery);
  }, [slashPopoverVisible, inSkillSubView, slashMenuState.commandQuery, enabledSkills, scenes]);

  const activeSlashCount = inSkillSubView
    ? filteredSlashSkills.length
    : filteredSlashCommands.length + directSlashSkills.length;

  const clampedSlashIndex =
    activeSlashCount > 0 ? Math.min(slashActiveIndex, activeSlashCount - 1) : 0;

  /** 键盘/悬停切换选中项时，确保整项完整滚入菜单可视区域，避免被底部裁切 */
  useLayoutEffect(() => {
    if (!slashPopoverVisible) return;
    const list = slashListRef.current;
    if (!list) return;
    const active = list.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!active) return;
    const listRect = list.getBoundingClientRect();
    const itemRect = active.getBoundingClientRect();
    const margin = 6;
    if (itemRect.top < listRect.top + margin) {
      list.scrollTop -= listRect.top + margin - itemRect.top;
    } else if (itemRect.bottom > listRect.bottom - margin) {
      list.scrollTop += itemRect.bottom - (listRect.bottom - margin);
    }
  }, [clampedSlashIndex, inSkillSubView, activeSlashCount, inputText, slashPopoverVisible]);

  /** 发起多 Agent 闭环编排流水线（含启动前引擎就绪预检与回退拦截） */
  const launchOrchestration = async (
    rawPrompt: string,
    mode: WorkflowRunMode,
    fallbackUnavailableToNative = false
  ): Promise<boolean> => {
    if (orchestrating || sending) return false;
    polish.cancelAll(true);

    let prompt = rawPrompt.trim();
    if (!prompt && mode === "review_only") {
      prompt = "请对当前工作区代码进行全面只读审测，识别潜在缺陷并按责任端自动返工修复";
    }
    if (!prompt) {
      pushToast("请输入要协同编排的需求内容", "error");
      setOrchestrateBarOpen(true);
      textareaRef.current?.focus();
      return false;
    }
    if (composerBudget.sendBlocked) {
      pushToast(
        composerBudget.truncatedRecovery
          ? `检测到草稿曾被截断（缺失约 ${composerBudget.missingChars} 个字符），请先核对并解除锁定后再发起编排`
          : `正文超出 ${composerBudget.overflow} 个字符单位，已保留完整内容；请缩短或转为附件后再发送`,
        "error",
      );
      return false;
    }
    if (hasUploadingAttachments) {
      pushToast("附件正在上传，请稍候再发起编排", "info");
      return false;
    }
    if (hasFailedAttachments) {
      pushToast("存在上传失败的附件，请先重试或移除", "error");
      return false;
    }
    // 随编排一并提交当前就绪附件（图片/文档），后端会落地为可读文件并注入各角色任务提示
    const attachmentInputs = draftsToAttachmentInputs(attachments);
    const workflowInput: StartWorkflowInput = {
      prompt,
      mode,
      ...(attachmentInputs.length > 0 ? { attachments: attachmentInputs } : {}),
      ...(fallbackUnavailableToNative ? { fallbackUnavailableToNative: true } : {})
    };
    const shouldQueueWorkflow = isStreaming || hasActiveWorkflow || Boolean(messageQueue?.items.length);

    const draftKey = draftKeyForSession(activeDraftSessionId);
    setOrchestrating(true);
    try {
      if (shouldQueueWorkflow) {
        if (!await queueWorkflow(workflowInput)) return false;
      } else {
        if (!fallbackUnavailableToNative) {
          const preflight = await preflightOrchestration({ mode });
          if (preflight && !preflight.ok) {
            setPreflightBlocker({
              prompt,
              mode,
              result: preflight
            });
            return false;
          }
        }
        const run = await startWorkflow(workflowInput);
        if (!run) return false;
      }

      setPreflightBlocker(null);
      setOrchestrateBarOpen(false);
      if (editCopiesRef.current[draftKey]) {
        commitEditCopies((prev) => closeMessageEditCopy(prev, draftKey));
      } else {
        composerTextStore.clear(draftKey);
        // 清空已随编排提交的普通附件草稿
        for (const att of rawAttachments) rawRemoveAttachment(att.id);
      }
      setSlashSubView(null);
      setSlashDismissed(false);
      return true;
    } finally {
      setOrchestrating(false);
    }
  };

  /** 执行一级斜杠命令（按触发来源决定是否清理斜杠输入与引用，手动打开保留草稿） */
  const executeSlashCommand = (cmdId: SlashCommandId) => {
    const fromInput = slashMenuState.source === "input";
    if (cmdId === "/skill") {
      setSlashSubView("skill");
      if (fromInput) {
        setInputText("/skill ");
      } else {
        setSlashManualOpen(true);
      }
      setSlashDismissed(false);
      setSlashActiveIndex(0);
      textareaRef.current?.focus();
      return;
    }

    const nextText = nextInputAfterSlashPick(inputText, slashMenuState.source);
    if (nextText !== inputText) setInputText(nextText);
    if (fromInput) {
      clearQuotesForActiveView();
    }
    setSlashManualOpen(false);
    setSlashSubView(null);
    setSlashDismissed(false);
    setSlashActiveIndex(0);

    if (cmdId === "/orchestrate") {
      setOrchestrateBarOpen(true);
      textareaRef.current?.focus();
      return;
    }
    if (cmdId === "/flow") {
      openDagStudio();
      return;
    }
    if (cmdId === "/compact") {
      void compactCurrentSession();
    } else if (cmdId === "/new") {
      if (boundBot) void openSession({ kind: "extra", bot: boundBot });
      else void createSession();
    } else if (cmdId === "/model") {
      setModelPopoverOpen(true);
    } else if (cmdId === "/mcp") {
      openSettings("mcp");
    } else if (cmdId === "/settings") {
      openSettings("models");
    }
  };

  /** 从斜杠命令菜单选用并挂载 Skill（按触发来源决定是否清理斜杠输入与引用，保留原有草稿） */
  const handlePickSlashSkill = (skill: ExtensionSkill) => {
    const fromInput = slashMenuState.source === "input";
    setSelectedSkillId(skill.id);
    const nextText = nextInputAfterSlashPick(inputText, slashMenuState.source);
    if (nextText !== inputText) setInputText(nextText);
    if (fromInput) {
      clearQuotesForActiveView();
    }
    setSlashManualOpen(false);
    setSlashSubView(null);
    setSlashDismissed(false);
    setSlashActiveIndex(0);
    textareaRef.current?.focus();
  };

  /** 原子提交引擎与模型选择：跨引擎切换失败或异步切走会话时绝不覆盖本地模型 */
  const selectEngineAndModel = (input: {
    targetHarnessId: HarnessId;
    modelId?: string;
    options?: SwitchSessionHarnessOptions;
    applyLocalModel: () => void;
  }) => {
    const originSessionId = activeSessionIdRef.current;
    setModelPopoverOpen(false);
    void commitEngineModelSelection({
      targetHarnessId: input.targetHarnessId,
      currentHarnessId: activeHarness,
      originSessionId,
      getActiveSessionId: () => activeSessionIdRef.current,
      switchSessionHarness: () => switchSessionHarness(input.targetHarnessId, input.modelId, input.options),
      applyLocalModel: input.applyLocalModel
    });
    textareaRef.current?.focus();
  };

  const handleInputChange = (nextValue: string) => {
    polish.onUserEdit();
    setInputText(nextValue);
    setSlashManualOpen(false);
    setSlashDismissed(false);
    setSlashActiveIndex(0);
    if (!nextValue.startsWith("/")) {
      setSlashSubView(null);
    } else if (!/^\/skill/i.test(nextValue)) {
      setSlashSubView(null);
    }
  };

  const outgoingMessageMode = resolveOutgoingMessageMode({
    isStreaming,
    hasActiveWorkflow,
    queueItems: messageQueue?.items.length ?? 0,
    queuePaused: Boolean(messageQueue?.paused)
  });
  const shouldQueue = outgoingMessageMode === "queued";
  const preservePausedQueue = outgoingMessageMode === "direct-preserve-queue" &&
    !orchestrateBarOpen && !parseOrchestrateCommand(inputText).matched;
  const steeringSupported = activeHarnessInfo.capabilities.supportsSteering === true;
  const guidanceReady =
    runtimeStatus === "online" &&
    !sessionInteractionBlocked &&
    !composerDraftOnly &&
    isStreaming &&
    !isStopping &&
    Boolean(streamingTurnId) &&
    !hasActiveWorkflow &&
    !orchestrateBarOpen &&
    !sending &&
    !orchestrating &&
    !guiding &&
    !editingMessageMeta &&
    !hasAttachments &&
    !selectedSkillId &&
    Boolean(inputText.trim() || hasReplyQuotes) &&
    !inputText.trim().startsWith("/");
  // 引擎是否真的能接收引导以运行时按当前连接给出的结果为准（如 Pi 要等它确认启动本轮）。
  const canGuide = guidanceReady && steeringSupported && (turnInput?.turn?.guidanceReady ?? true);

  const handleGuide = async () => {
    if (guiding || composerDraftOnly) return;
    if (!isStreaming || !streamingTurnId) return;
    polish.cancelAll(true);
    if (hasAttachments || selectedSkillId) {
      pushToast("实时引导仅支持纯文本，附件和技能请排到下一轮", "info");
      return;
    }
    if (composerBudget.sendBlocked) {
      pushToast(
        composerBudget.truncatedRecovery
          ? `检测到草稿曾被截断（缺失约 ${composerBudget.missingChars} 个字符），请先核对并解除锁定后再引导`
          : `正文超出 ${composerBudget.overflow} 个字符单位，已保留完整内容；请缩短或转为附件后再引导`,
        "error",
      );
      return;
    }
    if (!guidanceReady) return;
    const content = composeMessageWithQuotes(inputText, replyQuotes);
    const restoredText = inputText;
    const restoredQuotes = [...replyQuotes];
    const draftKey = draftKeyForSession(activeDraftSessionId);
    setGuiding(true);
    composerTextStore.clear(draftKey);
    setInputText("");
    setSlashSubView(null);
    setSlashDismissed(false);
    const result = await sendGuidance(content, {
      restoreTextOnFailure: true,
      restoreText: restoredText,
      restoreQuotes: restoredQuotes
    });
    // 重试命中原记录的提示（含原文放回输入框）由 sendGuidance 统一给出。
    if (result && !result.replayed) {
      // 只有实时引导按回执报告进度；内置引擎的引导经指令队列注入，记录仅用于去重，进度看队列栏。
      const steered = result.operation?.channel === "steer" ? result.operation : undefined;
      if (steered?.state === "accepted") {
        pushToast("引擎已受理这条引导，本轮下个步骤送达；送达后才显示在对话里", "info");
      } else if (steered?.state === "delivered") {
        pushToast("引导已送达当前轮次", "info");
      } else if (steered?.state === "missed") {
        pushToast("这条引导未送达本轮，可从状态条取回原文", "info");
      } else if (steered?.state === "uncertain") {
        pushToast("无法确认这条引导是否已送达，请查看本轮回复；需要时从状态条取回原文", "info");
      } else if (result.mode === "queued") {
        pushToast("当前引擎不支持中途引导，已加入下一轮队列", "info");
      } else if (activeHarness === "creaone-native") {
        pushToast("已安排引导当前轮次，将在下个工具节点安全注入", "info");
      } else {
        pushToast("已向当前轮次发送引导", "info");
      }
    }
    setGuiding(false);
    textareaRef.current?.focus();
  };

  /** 本地判定只用于菜单项置灰与说明；受理时运行时会按真实状态再核对一次。 */
  const stopAndSendGate = resolveStopAndSendGate({
    snapshot: turnInput,
    streaming: isStreaming,
    stopping: isStopping || stoppingAndSending,
    contentReady: Boolean(inputText.trim() || hasReplyQuotes),
    plainText: !hasAttachments && !selectedSkillId,
    orchestrationFree: !hasActiveWorkflow && !orchestrateBarOpen && !orchestrating,
    interactive: runtimeStatus === "online" && !sessionInteractionBlocked && !sending && !guiding && !editingMessageMeta
  });
  const stopAndSendHint = stopAndSendGate.reason ?? "旧轮完全收尾后发送这条消息，原有队列保持暂停";

  /** 停止当前轮并发送只从「更多」菜单显式选择，不绑定快捷键，也不占主按钮。 */
  const handleStopAndSend = async () => {
    setMoreMenuOpen(false);
    polish.cancelAll(true);
    if (composerBudget.sendBlocked) {
      pushToast(
        composerBudget.truncatedRecovery
          ? `检测到草稿曾被截断（缺失约 ${composerBudget.missingChars} 个字符），请先核对并解除锁定后再发送`
          : `正文超出 ${composerBudget.overflow} 个字符单位，已保留完整内容；请缩短或转为附件后再发送`,
        "error",
      );
      return;
    }
    if (!stopAndSendGate.allowed) {
      pushToast(stopAndSendHint, "info");
      return;
    }
    if (!isStreaming || !streamingTurnId) return;
    const content = composeMessageWithQuotes(inputText, replyQuotes);
    const restoredText = inputText;
    const restoredQuotes = [...replyQuotes];
    const draftKey = draftKeyForSession(activeDraftSessionId);
    setStoppingAndSending(true);
    composerTextStore.clear(draftKey);
    setInputText("");
    setSlashSubView(null);
    setSlashDismissed(false);
    // 被拒绝时原文留在输入框；受理后由上方状态条显示进度，真正发送时才出现用户消息。
    await stopAndSend(content, {
      restoreTextOnFailure: true,
      restoreText: restoredText,
      restoreQuotes: restoredQuotes
    });
    setStoppingAndSending(false);
    textareaRef.current?.focus();
  };

  useEffect(() => {
    if (!isStreaming) setMoreMenuOpen(false);
  }, [isStreaming]);

  const handleSend = async () => {
    if (sending || orchestrating || guiding) return;
    polish.cancelAll(true);
    const cmdMatch = parseOrchestrateCommand(inputText);
    if (cmdMatch.matched) {
      if (!cmdMatch.prompt && orchestrateMode !== "review_only") {
        setInputText("");
        clearQuotesForActiveView();
        setSlashSubView(null);
        setSlashDismissed(false);
        setOrchestrateBarOpen(true);
        pushToast("请在输入框填写研发需求后，点击「⚡ 发起闭环编排」", "info");
        textareaRef.current?.focus();
        return;
      }
      await launchOrchestration(composeMessageWithQuotes(cmdMatch.prompt, replyQuotes), orchestrateMode);
      return;
    }

    if (orchestrateBarOpen) {
      await launchOrchestration(composeMessageWithQuotes(inputText, replyQuotes), orchestrateMode);
      return;
    }

    if (composerBudget.sendBlocked) {
      pushToast(
        composerBudget.truncatedRecovery
          ? `检测到草稿曾被截断（缺失约 ${composerBudget.missingChars} 个字符），请先核对并解除锁定后再发送`
          : `正文超出 ${composerBudget.overflow} 个字符单位，已保留完整内容；请缩短或转为附件后再发送`,
        "error",
      );
      return;
    }
    if (hasUploadingAttachments) {
      pushToast("附件正在上传，请稍候再发送", "info");
      return;
    }
    if (hasFailedAttachments) {
      pushToast("存在上传失败的附件，请先重试或移除", "error");
      return;
    }
    if (!inputText.trim() && !hasReplyQuotes && !hasAttachments) return;
    setSending(true);
    const draftKey = draftKeyForSession(activeDraftSessionId);
    const restoredText = inputText;
    const restoredQuotes = [...replyQuotes];
    const content = composeMessageWithQuotes(inputText, restoredQuotes);
    const prevEditCopy = editCopiesRef.current[draftKey] ?? null;
    if (prevEditCopy) {
      commitEditCopies((prev) => closeMessageEditCopy(prev, draftKey));
    } else {
      composerTextStore.clear(draftKey);
    }
    setSlashSubView(null);
    setSlashDismissed(false);
    if (!activeDraftSessionId && collabChoice) collabCarryOverRef.current = true;
    const ok = await sendMessage(content, prevEditCopy
      ? {
          isolated: true,
          attachments: prevEditCopy.attachments,
          skillIds: prevEditCopy.skillId ? [prevEditCopy.skillId] : undefined,
          queue: shouldQueue,
          collaborationMode: collaborationMode,
          ...(replyTarget ? { replyTo: replyTarget } : {})
        }
      : {
          restoreTextOnFailure: true,
          restoreText: restoredText,
          restoreQuotes: restoredQuotes,
          queue: shouldQueue,
          collaborationMode: collaborationMode,
          ...(replyTarget ? { replyTo: replyTarget } : {})
        });
    if (ok) setReplyTarget(null);
    if (!ok) collabCarryOverRef.current = false;
    if (ok && preservePausedQueue) {
      pushToast("已单独发送这条，原暂停队列保持不变", "info");
    }
    if (!ok && prevEditCopy) {
      // H03：编辑副本发送失败时按原会话键恢复独立副本，绝不污染原普通草稿。
      commitEditCopies((prev) => openMessageEditCopy(prev, draftKey, prevEditCopy));
    }
    setSending(false);
  };

  /** 复制历史用户消息内容 */
  const handleCopyUserMessage = async (entry: ChatEntry) => {
    const ok = await copyTextToClipboard(entry.content);
    if (!ok) {
      pushToast("复制失败，请手动选中文本复制", "error");
      return;
    }
    setCopiedUserEntryId(entry.id);
    if (copyResetTimerRef.current !== null) {
      window.clearTimeout(copyResetTimerRef.current);
    }
    copyResetTimerRef.current = window.setTimeout(() => {
      setCopiedUserEntryId((prev) => (prev === entry.id ? null : prev));
    }, 1800);
    pushToast("已复制消息内容");
  };

  /** 点击回复引用时定位原消息；未加载的历史不臆测位置。 */
  const locateMessage = (messageId: string) => {
    const selector = `[data-message-id="${typeof CSS !== "undefined" && CSS.escape ? CSS.escape(messageId) : messageId}"]`;
    const element = document.querySelector<HTMLElement>(selector);
    if (!element) {
      pushToast("原消息不在当前已加载的历史中，可加载更早消息后再定位", "info");
      return;
    }
    element.scrollIntoView({ behavior: "smooth", block: "center" });
    element.classList.add("msg-reply-highlight");
    window.setTimeout(() => element.classList.remove("msg-reply-highlight"), 1600);
  };

  /** H03：将历史用户消息载入独立编辑副本，全程不读写原普通草稿正文、附件、引用、技能与截断锁 */
  const handleEditUserMessage = (entry: ChatEntry) => {
    const draftKey = draftKeyForSession(activeDraftSessionId);
    const parsed = parseMessageQuoteBlocks(entry.content);
    let restoredAttachments: DraftAttachment[] = [];
    if (entry.attachments && entry.attachments.length > 0) {
      restoredAttachments = entry.attachments.map((att) => ({
        ...att,
        previewUrl:
          att.kind === "image"
            ? att.previewUrl ||
              (activeSession?.id && isServerAttachmentId(att.id)
                ? attachmentImageUrls[att.id]
                : undefined)
            : undefined,
        status: "ready"
      }));
    } else if (entry.attachedFiles && entry.attachedFiles.length > 0) {
      restoredAttachments = entry.attachedFiles.map((filePath) => ({
        id: createLocalAttachmentId("wsfile"),
        kind: "file",
        name: filePath,
        path: filePath,
        mime: "",
        size: 0,
        status: "ready"
      }));
    }
    const copy: MessageEditCopy = {
      editInstanceId: createEditInstanceId(),
      entryId: entry.id,
      preview: summarizeEditTargetPreview(entry.content),
      text: parsed.body,
      quotes: parsed.quotes.map((quote) => ({
        id: createReplyQuoteId(),
        text: quote.text,
        truncated: quote.truncated
      })),
      attachments: restoredAttachments,
      skillId: entry.skillIds?.[0] ?? null,
    };
    commitEditCopies((prev) => openMessageEditCopy(prev, draftKey, copy));
    setSlashSubView(null);
    setSlashManualOpen(false);
    setSlashDismissed(true);
    setSlashActiveIndex(0);
    window.setTimeout(() => {
      const textarea = textareaRef.current;
      if (!textarea) return;
      textarea.focus();
      const len = parsed.body.length;
      textarea.setSelectionRange(len, len);
    }, 0);
  };

  /** H03：取消编辑历史消息并丢弃独立副本，原普通草稿（正文/附件/引用/技能/截断锁）纹丝未动 */
  const handleCancelEditMessage = () => {
    const draftKey = draftKeyForSession(activeDraftSessionId);
    const activeCopy = editCopiesRef.current[draftKey];
    if (!activeCopy) return;
    polish.cancelAll(true);
    for (const att of activeCopy.attachments) {
      if (att.previewUrl?.startsWith("blob:")) revokeAttachmentPreviewUrl(att.previewUrl);
    }
    commitEditCopies((prev) => closeMessageEditCopy(prev, draftKey));
    setSlashDismissed(false);
    textareaRef.current?.focus();
  };

  const guideShortcutLabel = shortcutDisplayText(appShortcuts.guideTurn, osStyle);
  const guideShortcutSuffix = guideShortcutLabel ? `（${guideShortcutLabel}）` : "";

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法组合输入态期间不拦截键盘导航与回车
    if (e.nativeEvent.isComposing) return;

    if (shortcutMatchesEvent(appShortcuts.guideTurn, e.nativeEvent, osStyle)) {
      e.preventDefault();
      if (isStreaming && !isStopping) void handleGuide();
      return;
    }

    const plainEnter = e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey;

    if (slashPopoverVisible) {
      if (e.key === "ArrowDown" && activeSlashCount > 0) {
        e.preventDefault();
        setSlashActiveIndex((prev) => (prev + 1) % activeSlashCount);
        return;
      }
      if (e.key === "ArrowUp" && activeSlashCount > 0) {
        e.preventDefault();
        setSlashActiveIndex((prev) => (prev - 1 + activeSlashCount) % activeSlashCount);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (inSkillSubView && (slashMenuState.source === "manual" || !inputText.match(/^\/skill\s+/i))) {
          setSlashSubView(null);
        } else {
          setSlashManualOpen(false);
          setSlashDismissed(true);
        }
        return;
      }
      if ((e.key === "Tab" || plainEnter) && activeSlashCount > 0) {
        e.preventDefault();
        if (inSkillSubView) {
          const picked = filteredSlashSkills[clampedSlashIndex];
          if (picked) handlePickSlashSkill(picked);
        } else if (clampedSlashIndex < filteredSlashCommands.length) {
          const picked = filteredSlashCommands[clampedSlashIndex];
          if (picked) executeSlashCommand(picked.id);
        } else {
          const picked = directSlashSkills[clampedSlashIndex - filteredSlashCommands.length];
          if (picked) handlePickSlashSkill(picked);
        }
        return;
      }
    }

    if (plainEnter) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const attachFilesToActiveView = (files: File[]) => {
    const capturedSessionId = activeSessionIdRef.current;
    const capturedKey = draftKeyForSession(capturedSessionId);
    const copy = editCopiesRef.current[capturedKey];
    if (copy) {
      const capturedInstanceId = copy.editInstanceId;
      void uploadStandaloneAttachmentFiles(files, {
        sessionId: capturedSessionId,
        existingCount: copy.attachments.length,
        onPlaceholdersAdded: (items) => {
          commitEditCopies((prev) =>
            appendEditCopyAttachments(prev, capturedKey, capturedInstanceId, items),
          );
        },
        isItemActive: (localId) => {
          const liveCopy = editCopiesRef.current[capturedKey];
          return Boolean(
            liveCopy &&
            liveCopy.editInstanceId === capturedInstanceId &&
            liveCopy.attachments.some((att) => att.id === localId),
          );
        },
        onItemSettled: (localId, patch) => {
          let applied = false;
          commitEditCopies((prev) => {
            const settled = settleEditCopyAttachment(prev, capturedKey, capturedInstanceId, localId, patch);
            applied = settled.applied;
            return settled.next;
          });
          return applied;
        },
      });
      return;
    }
    void enqueueAttachmentFiles(files);
  };

  /** 处理原生文件选择、粘贴与输入框拖放采集 */
  const handleFilesSelected = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files: File[] = [];
    for (let i = 0; i < fileList.length; i += 1) {
      const f = fileList.item(i);
      if (f) files.push(f);
    }
    if (files.length > 0) {
      attachFilesToActiveView(files);
    }
  };

  /** 输入框焦点态粘贴：含图片/文件时拦截并作为附件采集，纯文本完全放行 */
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const { files } = classifyClipboard(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      attachFilesToActiveView(files);
    }
  };

  const hasDraggedFiles = (dt: DataTransfer | null): boolean => {
    if (!dt) return false;
    return Array.from(dt.types ?? []).includes("Files");
  };

  const handleComposerDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDraggingFiles(true);
  };

  const handleComposerDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleComposerDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDraggingFiles(false);
    }
  };

  const handleComposerDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDraggingFiles(false);
    handleFilesSelected(e.dataTransfer.files);
  };

  /** 计算底部遥测状态栏展示指标（不再使用硬编码 128000，未知窗口显示 —） */
  const sessionStats = useMemo(() => recoverLegacyStats(reportedStats, chatEntries, activeHarness),
    [reportedStats, chatEntries, activeHarness]);
  const safeContextWindow = sessionStats.contextWindow > 0 ? sessionStats.contextWindow : 0;
  const hasValidContextWindow = safeContextWindow > 0;
  const safeContextBudget = effectiveContextBudget(sessionStats);
  const contextTokens = Math.max(0, sessionStats.lastContextTokens);
  const contextRatio = safeContextBudget > 0 ? contextTokens / safeContextBudget : 0;
  const isContextHigh = safeContextBudget > 0 && contextRatio >= 0.75;
  const isContextCritical = safeContextBudget > 0 && contextRatio >= 0.9;
  // 上下文提示使用落定统计，实时轮次详情由底栏独立订阅，不把上一轮标为当前轮。
  const cacheDisplay = describeCacheTelemetry({
    stats: sessionStats,
    isStreaming: false,
    harness: activeHarness
  });
  const usageEstimated = sessionStats.usageEstimated;
  const contextEstimated = sessionStats.contextEstimated || currentModelContextResolution?.source === "fallback";
  const percentLabel = contextPercentLabel(contextTokens, safeContextBudget);
  const telemetrySourceLine = currentModelContextResolution
    ? formatContextWindowTooltip(currentModelContextResolution, {
        offlineEstimated: activeHarness === "creaone-native" && !modelContextWindowsLoaded
      })
    : activeHarness !== "creaone-native" && selectedHarnessModelId
      ? "上下文窗口：等待引擎上报"
      : "上下文窗口：未知（尚未配置模型）";
  const lastTelemetry = sessionStats.lastTurnTelemetry;
  const telemetryMs = (value: number | null | undefined, fallback = "未记录") =>
    typeof value === "number" ? `${Math.round(value)}ms` : fallback;
  const setupBreakdown = lastTelemetry ? [
    lastTelemetry.skillMatchMs !== undefined ? `技能匹配 ${telemetryMs(lastTelemetry.skillMatchMs)}` : null,
    lastTelemetry.memoryQueryMs !== undefined ? `记忆查询 ${telemetryMs(lastTelemetry.memoryQueryMs)}` : null,
    lastTelemetry.toolBuildMs !== undefined ? `工具构建 ${telemetryMs(lastTelemetry.toolBuildMs)}` : null,
    lastTelemetry.contextAssemblyMs !== undefined ? `上下文拼接 ${telemetryMs(lastTelemetry.contextAssemblyMs)}` : null,
  ].filter((part): part is string => part !== null) : [];
  const telemetryDetailTooltip = [
    hasValidContextWindow
      ? `当前上下文占用：${contextTokens.toLocaleString()} / ${safeContextBudget.toLocaleString()} tokens (${percentLabel})`
      : `当前上下文占用：${contextTokens.toLocaleString()} tokens（窗口上限未知）`,
    cacheDisplay.sessionLine,
    `统计覆盖：${cacheDisplay.coverageLabel} · 来源：${cacheDisplay.sourceLabel}`,
    "注：累计 Token 仅反映上下文与缓存命中统计，不等同于单次上下文占用或实际计费 Token。",
    ...(lastTelemetry ? [
      `最近一轮：${lastTelemetry.taskTier} · 耗时 ${Math.round(lastTelemetry.totalElapsedMs)}ms` +
        `（排队 ${telemetryMs(lastTelemetry.queueWaitMs)} / 准备 ${telemetryMs(lastTelemetry.setupMs)}` +
        `${setupBreakdown.length ? `（${setupBreakdown.join(" / ")}）` : ""}` +
        ` / 名额等待 ${telemetryMs(lastTelemetry.providerWaitMs)}` +
        ` / 模型 ${telemetryMs(lastTelemetry.modelRequestMs)}` +
        ` / 重试 ${telemetryMs(lastTelemetry.retryMs)}` +
        ` / 人工接管 ${telemetryMs(lastTelemetry.handoffMs)}）`,
      `工具执行 ${telemetryMs(lastTelemetry.toolDurationMs)} · 审批等待 ${telemetryMs(lastTelemetry.approvalWaitMs)}` +
        ` · 验证 ${telemetryMs(lastTelemetry.validationMs)} · 未归类 ${telemetryMs(lastTelemetry.unclassifiedMs)}`,
      `最近一轮从发送至首 Token：${
        lastTelemetry.firstTokenLatencyMs === null
          ? "未观察到有效输出"
          : lastTelemetry.firstTokenLatencyMs === undefined
            ? "未记录"
          : telemetryMs(lastTelemetry.firstTokenLatencyMs)
      } · 模型请求首字等待：${
        lastTelemetry.ttftMs === null ? "未知" : telemetryMs(lastTelemetry.ttftMs)
      }`,
      `最近一轮调用：模型 ${lastTelemetry.modelRequestsReported === false ? "未报告" : `${lastTelemetry.modelRequests} 次`}` +
        ` · 工具 ${lastTelemetry.toolCalls} 次` +
        `（失败 ${lastTelemetry.toolFailures} / 重试 ${lastTelemetry.retries} / 干预 ${lastTelemetry.progressInterventions}）`,
      ...(lastTelemetry.desktopActions === undefined ? [] : [
        `界面动作 ${lastTelemetry.desktopActions} 次 · 审批 ${lastTelemetry.approvals ?? 0} 次` +
          ` · 截图 ${lastTelemetry.desktopScreenshots ?? 0} 次`
      ]),
      ...(cacheDisplay.turnLine ? [cacheDisplay.turnLine] : []),
      `最近一轮推理 Token：${lastTelemetry.tokens.reasoningTokens !== null ? lastTelemetry.tokens.reasoningTokens.toLocaleString() : "未知"}` +
        `（末次上下文 ${lastTelemetry.tokens.lastContextTokens.toLocaleString()}）`
    ] : []),
    usageEstimated ? "≈ 表示含文本估算值。估算部分不计入任务用量，旧会话仅估算已加载记录。" : "",
    contextEstimated ? "上下文用量或窗口为估算值，可能不含引擎内部记录" : "",
    telemetrySourceLine,
    "上下文与速度对应当前引擎，轮次、步数和用量按会话累计",
    ...contextStatusLines(contextStatus, activeHarness)
  ].filter(Boolean).join("\n");
  const contextOrganizing = contextStatus?.state === "running";

  const handleDraftRecovery = useCallback((text: string) => {
    const current = composerTextStore.getText(draftKeyForSession(activeDraftSessionId));
    if (!current.includes(text)) setInputText(current ? current + "\n\n" + text : text);
    textareaRef.current?.focus();
  }, [activeDraftSessionId, setInputText]);

  const latestMessage = chatEntries.at(-1);
  const lastFinishedReply = useMemo(() => {
    for (let i = chatEntries.length - 1; i >= 0; i--) {
      const entry = chatEntries[i];
      if (entry.role === "assistant" && entry.endedAt) return entry.id;
    }
  }, [chatEntries]);
  const continueStepsRef = useRef<() => void>(() => {});
  continueStepsRef.current = () => {
    if (isStreaming || sending) return;
    void sendMessage("请继续执行上面尚未完成的剩余步骤，并在完成后汇总最终结果。", { isolated: true });
  };
  const handleContinueRemainingSteps = useCallback(() => {
    continueStepsRef.current();
  }, []);
  const handleCopyReply = useCallback(() => {
    pushToast("已复制回复内容");
  }, [pushToast]);
  const retrySourceByAssistantId = useMemo(() => buildRetrySourceMap(chatEntries), [chatEntries]);
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;
  const retryingRef = useRef(false);
  const retryReplyRef = useRef<(entryId: string) => Promise<void>>(async () => {});
  retryReplyRef.current = async (entryId: string) => {
    if (isStreamingRef.current || sending || retryingRef.current) return;
    const source = retrySourceByAssistantId.get(entryId);
    if (!source) return;
    const { candidates, unavailableNames } = extractRetryAttachments(
      source,
      (id) => attachmentImageUrls[id]
    );
    const retryOverride = {
      ...(source.harnessId ? { harnessId: source.harnessId } : {}),
      ...(source.modelId ? { modelId: source.modelId } : {}),
      ...(source.providerId ? { providerId: source.providerId } : {}),
      ...(source.reasoningLevel ? { reasoning: source.reasoningLevel } : {}),
      ...(source.scene ? { scene: source.scene } : {}),
    };
    const hasRetryOverride = Object.keys(retryOverride).length > 0;
    if (candidates.length === 0 && unavailableNames.length === 0) {
      await sendMessage(source.content, {
        isolated: true,
        skillIds: source.skillIds,
        ...(hasRetryOverride ? { retryOverride } : {}),
      });
      return;
    }
    const sessionId = activeSession?.id;
    if (candidates.length > 0 && !sessionId) {
      pushToast("当前会话未就绪，无法校验原附件", "error");
      return;
    }
    retryingRef.current = true;
    try {
      let availableDrafts: DraftAttachment[] = [];
      const missingNames = [...unavailableNames];
      if (candidates.length > 0 && sessionId) {
        let checked;
        try {
          checked = await apiClient.checkAttachments(
            sessionId,
            candidates.map((item) => item.input),
            activeHarness
          );
        } catch {
          if (visibleSession.current === sessionId) {
            pushToast("校验原附件状态失败，请稍后重试", "error");
          }
          return;
        }
        if (visibleSession.current !== sessionId || isStreamingRef.current) return;
        const availableKeys = new Set(checked.available.map(attachmentInputKey));
        availableDrafts = candidates
          .filter((item) => availableKeys.has(item.key))
          .map((item) => item.draft);
        for (const item of candidates) {
          if (!availableKeys.has(item.key)) missingNames.push(item.draft.name);
        }
      }
      if (availableDrafts.length === 0) {
        pushToast(`原提问的附件已不可用（${missingNames.join("、")}），请重新添加附件后再发送`, "error");
        return;
      }
      if (missingNames.length > 0) {
        pushToast(`部分原附件已不可用，已跳过：${missingNames.join("、")}`, "info");
      }
      await sendMessage(source.content, {
        isolated: true,
        attachments: availableDrafts,
        skillIds: source.skillIds,
        ...(hasRetryOverride ? { retryOverride } : {}),
      });
    } finally {
      retryingRef.current = false;
    }
  };
  const handleRetryReply = useCallback((entryId: string) => {
    void retryReplyRef.current(entryId);
  }, []);

  const starters = activeWorkspace?.kind === "personal" ? personalStarters : projectStarters;
  const empty = !loadingSessionData && !timelineItems.length && !orphanTasks.length && !orphanApprovals.length && !isStreaming;
  const welcome = empty && !orchestrateBarOpen && !preflightBlocker && !hasAttachments && !hasReplyQuotes
    && !replyTarget;
  const needsModel = runtimeStatus === "online" && activeHarness === "creaone-native" && !selectedModelMeta;
  const handleSubmit = () => {
    if (runtimeStatus !== "online" || sessionInteractionBlocked || composerDraftOnly) return;
    if (composerBudget.sendBlocked) {
      pushToast(
        composerBudget.truncatedRecovery
          ? `检测到草稿曾被截断（缺失约 ${composerBudget.missingChars} 个字符），请先核对并解除锁定后再发送`
          : `正文超出 ${composerBudget.overflow} 个字符单位，已保留完整内容；请缩短或转为附件后再发送`,
        "error",
      );
      return;
    }
    if (needsModel && !orchestrateBarOpen && !parseOrchestrateCommand(inputText).matched) {
      openSettings("models");
      return;
    }
    void handleSend();
  };

  const streamingDesktopLiveState = useMemo(() => {
    if (!desktopState?.enabled) return undefined;
    return {
      actionPhase: desktopState.actionPhase,
      missingPermission: Boolean(desktopState.missingPermission || desktopState.blockingReason === "permission_missing"),
      handoffRequired: desktopState.handoffRequired,
    };
  }, [
    desktopState?.enabled,
    desktopState?.actionPhase,
    desktopState?.missingPermission,
    desktopState?.blockingReason,
    desktopState?.handoffRequired,
  ]);

  const renderTimelineItem = (item: (typeof timelineItems)[number], sourceCall?: string) => {
    if (item.kind === "workflow") {
      return (
        <WorkflowRunCard
          key={item.key}
          run={item.run}
          harnesses={harnesses}
          onApprove={approveWorkflow}
          onAbort={abortWorkflow}
          onExport={exportWorkflowMarkdown}
          onOpenDiffPanel={handleOpenTaskDiffPanel}
          onOpenStudio={() => openOrchestratorStudio("runtime", null, item.run.id)}
          onOpenDoc={(title, content) => setDocViewer({ title, content })}
          onLinkError={handleLinkError}
        />
      );
    }
    const entry = item.entry;
    return entry.role === "system" && entry.type === "session_compacted" ? (
      <CompactedSummaryCard key={entry.id} entry={entry} />
    ) : entry.role === "system" && entry.type === "harness_switched" ? (
      <HarnessSwitchedCard
        key={entry.id}
        entry={entry}
        harnesses={harnesses}
      />
    ) : entry.role === "system" ? (
      <div key={entry.id} className="msg-row anim-in">
        <div className="compact-divider">
          <div className="compact-summary-body expanded">{entry.content}</div>
        </div>
      </div>
    ) : entry.role === "user" ? (
      <div key={entry.id} className="msg-row anim-in" data-message-id={entry.id}>
        <div className="msg-user-wrap">
          {entry.imported && (
            <div className="imported-message-note" role="note">
              导入历史 · {entry.importSource?.harnessId === "claude-code" ? "Claude Code" : "Codex"} · 不参与本轮统计
            </div>
          )}
          {entry.replyTo && (
            <button type="button" className="msg-reply-ref" title="定位到原消息"
              onClick={() => locateMessage(entry.replyTo!.messageId)}>
              <CornerDownRight size={12} aria-hidden="true" />
              <span>{entry.replyTo.role === "assistant" ? "Bot" : "用户"}：{entry.replyTo.excerpt}</span>
            </button>
          )}
          <div className="msg-user">
            <UserMessageContent content={entry.content} />
            <MessageAttachments
              attachments={entry.attachments}
              attachedFiles={entry.attachedFiles}
              sessionId={activeSession?.id}
              resolveImageUrl={resolveAttachmentImageUrl}
              onOpenLightbox={handleOpenLightbox}
            />
            {entry.skillNames && entry.skillNames.length > 0 && (
              <div className="msg-user-attachments">
                {entry.skillNames.map((sk) => (
                  <span key={sk} className="tag-chip skill">
                    ⚡ {sk}
                  </span>
                ))}
              </div>
            )}
          </div>
          <div className="msg-user-actions" role="group" aria-label="用户消息操作">
            <button
              type="button"
              className={`msg-action-btn ${copiedUserEntryId === entry.id ? "copied" : ""}`}
              onClick={() => void handleCopyUserMessage(entry)}
              title="复制该条消息文本"
            >
              {copiedUserEntryId === entry.id ? "✓ 已复制" : "复制"}
            </button>
            {!entry.imported && (
              <button
                type="button"
                className={`msg-action-btn ${editingMessageMeta?.entryId === entry.id ? "active" : ""}`}
                onClick={() => handleEditUserMessage(entry)}
                title="回填到输入框修改后重新发送"
              >
                编辑
              </button>
            )}
            {!entry.imported && (
              <button
                type="button"
                className={`msg-action-btn ${replyTarget?.messageId === entry.id ? "active" : ""}`}
                onClick={() => setReplyTarget({
                  messageId: entry.id,
                  role: "user",
                  excerpt: entry.content.replace(/\s+/gu, " ").trim().slice(0, 120) || "（无正文）",
                })}
                title="引用这条消息回复"
              >
                ↪ 回复
              </button>
            )}
          </div>
        </div>
      </div>
    ) : (
      <React.Fragment key={entry.id}>
        {entry.imported && (
          <div className="imported-message-note assistant" role="note">
            导入历史 · {entry.importSource?.harnessId === "claude-code" ? "Claude Code" : "Codex"} · 原工具活动未导入
          </div>
        )}
        <AssistantMessageCard
          sourceCall={sourceCall}
          sessionId={activeSession?.id}
          entry={entry}
          scenes={scenes}
          harnesses={harnesses}
          tasks={entry.turnId ? (tasksByTurnId.get(entry.turnId) ?? EMPTY_TASKS) : EMPTY_TASKS}
          feed={entry.isStreaming && !sourceCall ? chatFeed : undefined}
          onStreamLayout={(entry.isStreaming || entry.id === lastFinishedReply) && !sourceCall ? followStream : undefined}
          streamingBusy={isStreaming || sending}
          stopping={isStopping && entry.turnId === streamingTurnId}
          isLatest={entry === latestMessage}
          showReplyFile={entry.id === lastFinishedReply}
          onDraftRecovery={entry === latestMessage && !sourceCall && !isStreaming && !sending && !editingMessageMeta &&
            !orchestrateBarOpen && !pendingApprovals.length && !loadingSessionData ? handleDraftRecovery : undefined}
          onContinueSteps={handleContinueRemainingSteps}
          onCopyReply={handleCopyReply}
          onRetryReply={!sourceCall && retrySourceByAssistantId.has(entry.id) ? handleRetryReply : undefined}
          onLinkError={handleLinkError}
          onQuoteReply={quoteReplyToComposer}
          onReplyTo={() => setReplyTarget({
            messageId: entry.id,
            role: "assistant",
            excerpt: entry.content.replace(/\s+/gu, " ").trim().slice(0, 120) || "（无正文）",
          })}
          onCancelTask={cancelAgentTask}
          onViewDiff={handleOpenTaskDiffPanel}
          botAuthor={botAuthor}
          dockApprovalIds={dockApprovalIds}
          turnEvidence={turnEvidenceByEntryId.get(entry.id)}
          onOpenTurnDiff={openTurnDiff}
          onOpenTurnTable={openTurnTable}
          onSummarize={summarizeBackgroundWorkers}
          desktopLiveState={entry.isStreaming ? streamingDesktopLiveState : undefined}
        />
      </React.Fragment>
    );
  };

  const [permissionChecking, setPermissionChecking] = useState(false);
  const [readyPermissionKey, setReadyPermissionKey] = useState<DesktopPermissionKey | null>(null);
  const lastMissingPermissionRef = useRef<DesktopPermissionKey | null>(null);
  const lastPermissionCheckRef = useRef(0);
  const openedSystemPermissionRef = useRef(false);

  const missingDesktopPermission = desktopState?.enabled && !desktopState.handoffRequired
    ? (desktopState.missingPermission ?? (desktopState.blockingReason === "permission_missing" ? "accessibility" : null))
    : null;

  useEffect(() => {
    if (missingDesktopPermission) {
      lastMissingPermissionRef.current = missingDesktopPermission;
      setReadyPermissionKey(null);
      return;
    }
    const prev = lastMissingPermissionRef.current;
    if (prev && desktopState?.permissions?.[prev] === true) {
      setReadyPermissionKey(prev);
      lastMissingPermissionRef.current = null;
      openedSystemPermissionRef.current = false;
    }
  }, [missingDesktopPermission, desktopState?.permissions]);

  const handleRecheckDesktopPermission = useCallback(async (restartHelper = true) => {
    if (permissionChecking) return;
    setPermissionChecking(true);
    try {
      const result = await refreshDesktopPermissions(restartHelper);
      const target = lastMissingPermissionRef.current;
      if (result && target && result.permissions[target] === true) {
        setReadyPermissionKey(target);
        lastMissingPermissionRef.current = null;
        openedSystemPermissionRef.current = false;
      }
    } finally {
      setPermissionChecking(false);
    }
  }, [permissionChecking, refreshDesktopPermissions]);

  useEffect(() => {
    if (!missingDesktopPermission) return;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastPermissionCheckRef.current < 1200) return;
      lastPermissionCheckRef.current = now;
      void handleRecheckDesktopPermission(openedSystemPermissionRef.current && desktopState?.platform === "darwin");
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    const unsubscribeWindow = window.creaoneHost?.onWorkbenchWindowState?.(snapshot => {
      if (snapshot.state === "visible") onFocus();
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribeWindow?.();
    };
  }, [missingDesktopPermission, desktopState?.platform, handleRecheckDesktopPermission]);

  const handleOpenDesktopPermissionSettings = useCallback(async (pane: DesktopPermissionKey) => {
    const opener = window.creaoneHost?.openDesktopPermissionSettings;
    if (!opener) return;
    const res = await opener(pane);
    if (res.opened) {
      openedSystemPermissionRef.current = true;
    }
  }, []);

  const waitingDesktopApproval = useMemo(
    () => pendingApprovals.some(item => item.toolName.startsWith("desktop_")),
    [pendingApprovals],
  );
  const desktopPillModel = useMemo(
    () => buildDesktopStatusPillModel({
      desktopState,
      missingDesktopPermission,
      readyPermissionKey,
      loadingSessionData,
      waitingApproval: waitingDesktopApproval,
    }),
    [desktopState, missingDesktopPermission, readyPermissionKey, loadingSessionData, waitingDesktopApproval],
  );
  const [desktopPopoverOpen, setDesktopPopoverOpen] = useState(false);
  const desktopPillWrapRef = useRef<HTMLDivElement | null>(null);
  const desktopPopoverRef = useRef<HTMLDivElement | null>(null);
  const [desktopPopoverPos, setDesktopPopoverPos] = useState<TooltipPosition>({
    left: 12,
    top: 12,
    maxHeight: 320,
    placement: "top",
    hidden: true,
  });

  useEffect(() => {
    if (!desktopPillModel.visible) setDesktopPopoverOpen(false);
  }, [desktopPillModel.visible]);

  const updateDesktopPopoverPos = useCallback(() => {
    const anchor = desktopPillWrapRef.current;
    if (!anchor) return;
    const anchorRect = anchor.getBoundingClientRect();
    const pop = desktopPopoverRef.current;
    const tooltipSize = pop
      ? {
          width: Math.ceil(pop.offsetWidth || pop.getBoundingClientRect().width || 320),
          height: Math.ceil(pop.offsetHeight || pop.getBoundingClientRect().height || 140),
        }
      : { width: 320, height: 140 };
    const viewport = {
      width: window.visualViewport?.width ?? window.innerWidth,
      height: window.visualViewport?.height ?? window.innerHeight,
    };
    const next = computeFloatingTooltipPosition({
      triggerRect: {
        left: anchorRect.left,
        top: anchorRect.top,
        right: anchorRect.right,
        bottom: anchorRect.bottom,
        width: anchorRect.width,
        height: anchorRect.height,
      },
      tooltipSize,
      viewport,
      obstacleRects: [],
      gap: 8,
      margin: 10,
      preferredPlacement: "top",
    });
    setDesktopPopoverPos(prev =>
      prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight && prev.placement === next.placement && prev.hidden === next.hidden
        ? prev
        : next,
    );
  }, []);

  useLayoutEffect(() => {
    if (!desktopPopoverOpen) return;
    updateDesktopPopoverPos();
  }, [desktopPopoverOpen, desktopState, missingDesktopPermission, readyPermissionKey, updateDesktopPopoverPos]);

  useEffect(() => {
    if (!desktopPopoverOpen) return;
    const onResize = () => updateDesktopPopoverPos();
    const onClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (desktopPillWrapRef.current?.contains(target)) return;
      if (desktopPopoverRef.current?.contains(target)) return;
      setDesktopPopoverOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setDesktopPopoverOpen(false);
      }
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", onResize);
    document.addEventListener("click", onClickOutside);
    document.addEventListener("keydown", onKeyDown);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(onResize);
      if (desktopPillWrapRef.current) observer.observe(desktopPillWrapRef.current);
      if (desktopPopoverRef.current) observer.observe(desktopPopoverRef.current);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
      document.removeEventListener("click", onClickOutside);
      document.removeEventListener("keydown", onKeyDown);
      observer?.disconnect();
    };
  }, [desktopPopoverOpen, updateDesktopPopoverPos]);

  return (
    <TaskContext.Provider value={taskContext}>
    <main className={`main-stage ${welcome ? "welcome" : ""} ${boundBot ? "bot-chat" : ""}`}>
      {/* Prompt Cache 延迟生效提示条 */}
      {cacheDirty && (
        <div className="cache-notice">
          <span>⚡ 检测到插件、技能或记忆变更：为保护当前对话 Prompt Cache，新配置将在下个会话生效。</span>
          <button
            type="button"
            className="btn btn-subtle"
            style={{ padding: "3px 9px", fontSize: "var(--ui-font-xs)" }}
            disabled={opening}
            onClick={() => boundBot ? void openSession({ kind: "extra", bot: boundBot }) : void refreshContextCache()}
          >
            立即刷新上下文（开新会话）
          </button>
        </div>
      )}
      {boundBot && (
        <div className="bot-chat-identity">
          <span className="bot-avatar" aria-hidden="true">
            {boundBot.avatar?.trim() ? boundBot.avatar.trim().slice(0, 2) : <Bot size={16} />}
          </span>
          <div className="bot-chat-identity-meta">
            <div className="bot-chat-identity-title">
              <strong>{boundBot.name}</strong>
              <span className="bot-identity-tag">Bot</span>
            </div>
            <small>
              {activeSession?.botEnabled === false ? "已停用 · " : "可用 · "}
              {readOnlyBot ? "只读保护" : activePermissionMode === "standard" ? "标准审批" : activePermMeta.label} · {activeSession?.workspaceName}
              {activeSession?.botSessionKind === "home" ? " · 主对话"
                : activeSession?.botSessionKind === "extra" ? " · 额外对话" : " · 执行会话"}
            </small>
          </div>
          <div className="bot-chat-identity-actions">
            <button type="button" className="btn btn-subtle bot-action-secondary" onClick={() => openBotPageTab("memories")}>记忆</button>
            <button type="button" className="btn btn-subtle bot-action-secondary" onClick={() => openBotPageTab("overview")}>计划</button>
            <button type="button" className="btn btn-subtle" onClick={() => openBotPageTab("config")}>Bot 详情</button>
            <button type="button" className="btn btn-subtle" disabled={opening}
              onClick={() => void openSession({ kind: "extra", bot: boundBot })}>新建 Bot 对话</button>
            <button type="button" className="btn btn-subtle bot-action-secondary"
              onClick={() => toggleRightPanel()}>{rightCollapsed ? "上下文" : "收起上下文"}</button>
            {boundBotTaskId && (
              <button type="button" className="btn btn-subtle"
                onClick={() => {
                  rememberTaskFocus(boundBotTaskId);
                  window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId: boundBotTaskId } }));
                  setMainView("tasks");
                }}>关联任务</button>
            )}
          </div>
        </div>
      )}
      {runFocus && (
        <div className="run-focus-banner" role="status">
          <span>正在查看执行记录 <code>{runFocus.runId.slice(0, 8)}</code> · {runFocus.label}</span>
          <button type="button" className="btn btn-subtle" onClick={clearRunFocus}>关闭定位</button>
        </div>
      )}

      {/* 消息流区域 */}
      {sourceTask && <section className="source-task" aria-label="来源任务">
        <header>
          <button type="button" className="btn btn-subtle" onClick={() => setSourceTask(null)}>← 返回对话</button>
          <span title={sourceTask.path}>来源任务 · {sourceTask.path}</span>
        </header>
        <div className="chat-scroll" key={sourceTask.turnId + ":" + sourceTask.callId}>
          {record?.task !== sourceTask ? <div role="status">正在读取任务…</div>
            : record.error ? <div role="alert">{record.error}</div>
            : reconcileChatEntriesWithActiveApprovals(record.entries, pendingApprovals).map((entry, order) =>
              renderTimelineItem({ kind: "entry", key: entry.id, entry, ts: 0, order }, sourceTask.callId))}
        </div>
      </section>}
      <div className="chat-scroll" ref={chatScrollRef} onScroll={handleChatScroll}
        onPointerDown={() => cancelPendingFollow()}
        onWheel={event => {
          if (event.deltaY < 0 && event.currentTarget.scrollTop > 0 &&
              !(event.target as Element).closest(".trace-body, .md-code-pre, .task-body pre")) {
            chatStickToBottomRef.current = false;
            cancelPendingFollow();
          }
        }} hidden={!!sourceTask}>
        {loadingSessionMessages ? (
          <div className="chat-skeleton" role="status" aria-label="正在加载会话消息">
            <div className="chat-skeleton-bar chat-skeleton-user" />
            <div className="chat-skeleton-assistant">
              <div className="chat-skeleton-head">
                <div className="chat-skeleton-bar" style={{ width: 20, height: 20, borderRadius: 6 }} />
                <div className="chat-skeleton-bar" style={{ width: 96, height: 12 }} />
              </div>
              <div className="chat-skeleton-bar" style={{ width: "100%", height: 14 }} />
              <div className="chat-skeleton-bar" style={{ width: "86%", height: 14 }} />
              <div className="chat-skeleton-bar" style={{ width: "62%", height: 14 }} />
            </div>
            <div className="chat-skeleton-bar chat-skeleton-user" style={{ width: "min(190px, 42%)" }} />
          </div>
        ) : empty ? (
          boundBot ? (
            <div className="bot-empty-stage anim-in">
              <span className="bot-avatar bot-avatar-xl" aria-hidden="true">
                {boundBot.avatar?.trim() ? boundBot.avatar.trim().slice(0, 2) : <Bot size={26} />}
              </span>
              <h1>{boundBot.name}</h1>
              <p className="bot-empty-desc">
                {boundBot.purpose?.trim() || "在授权工作空间内围绕你的目标提供持续分析、建议与协作。"}
              </p>
              <div className="bot-empty-meta">
                由 {resolveHarnessDisplayMeta(activeHarness, harnesses).shortLabel} 提供能力 · {activeSession?.workspaceName ?? activeWorkspace?.name} · {readOnlyBot ? "只读保护" : "标准审批"}
              </div>
              <div className="bot-empty-suggestions">
                {[
                  {
                    title: "先了解一下你的职责与边界",
                    desc: "确认当前 Bot 身份、权限上限与可用能力",
                    prompt: "你是谁，可以帮我干什么？",
                  },
                  {
                    title: readOnlyBot ? "审查最新变更与潜在风险" : "梳理当前项目的核心改进项",
                    desc: readOnlyBot ? "在只读边界内检查代码质量与回归风险" : "分析关键问题并按优先级列出建议",
                    prompt: readOnlyBot
                      ? "审查当前工作空间最新提交，按优先级列出潜在问题和回归风险。"
                      : "检查当前项目的关键健康状况，给出优先级明确的改进建议。",
                  },
                  {
                    title: "草拟定时巡检计划",
                    desc: "先生成计划预览，经你确认后才启用",
                    prompt: "帮我草拟一个每个工作日早上九点检查项目的定时计划，仅在发现异常时通知我。",
                  },
                ].map(item => (
                  <button
                    key={item.title}
                    type="button"
                    className="bot-empty-suggest-row"
                    onClick={() => {
                      handleInputChange(item.prompt);
                      textareaRef.current?.focus();
                    }}
                  >
                    <div>
                      <strong>{item.title}</strong>
                      <small>{item.desc}</small>
                    </div>
                    <span aria-hidden="true">↗</span>
                  </button>
                ))}
              </div>
            </div>
          ) : welcome && (
            <div className="empty-stage anim-in">
              <h1>
                {activeWorkspace?.name && (
                  <>在 <WorkspaceTitle name={activeWorkspace.name} /> </>
                )}
                开始新对话
              </h1>
              {needsModel && (
                <div className="welcome-model-setup" role="status">
                  <span className="welcome-model-setup-icon" aria-hidden="true">
                    <Brain size={18} />
                  </span>
                  <span className="welcome-model-setup-copy">
                    <strong>先连接一个模型</strong>
                    <small>添加模型供应商并选择可用模型后即可开始对话。</small>
                  </span>
                  <button
                    type="button"
                    className="btn btn-accent"
                    onClick={() => openSettings("models")}
                  >
                    配置模型
                  </button>
                </div>
              )}
              {runtimeStatus === "offline" && (
                <button className="connection-retry" onClick={() => void reconnectRuntime()}>
                  本地服务离线，点击重新连接
                </button>
              )}
            </div>
          )
        ) : (
          <>
            {history.before !== null && (
              <button className="history-earlier" disabled={history.loading} onClick={requestEarlier}>
                {history.loading ? "正在加载…" : "查看更早的消息"}
              </button>
            )}
            {timelineBlocks.map((block, idx) => (
              <HistoryBlock key={block.key} pinned={block.pinned || idx === timelineBlocks.length - 1 ||
                (jumpId !== null && block.items.some(item => item.kind === "entry" && item.entry.id === jumpId))}>
                {() => block.items.map(item => renderTimelineItem(item))}
              </HistoryBlock>
            ))}
          </>
        )}
        {orphanTasks.length > 0 && (
          <div className="msg-row anim-in">
            <div className="msg-assistant">
              <AgentTaskCardsBlock
                tasks={orphanTasks}
                harnesses={harnesses}
                title="当前会话协同任务汇总"
                turnEnded={!isStreaming}
                onCancelTask={cancelAgentTask}
                onViewDiff={handleOpenTaskDiffPanel}
              />
            </div>
          </div>
        )}
        {orphanApprovals.length > 0 && (
          <div className="msg-row anim-in">
            <div className="msg-assistant" style={{ gap: 8 }}>
              {orphanApprovals.map(appr => (
                <ApprovalHistoryAnchor
                  key={appr.approvalId}
                  approval={{ ...appr, status: "pending" }}
                  activeInDock={dockApprovalIds.has(appr.approvalId)}
                  positionText="编排/子任务申请 · 已移到下方统一确认"
                  onLocateApproval={requestDockApprovalFocus}
                />
              ))}
            </div>
          </div>
        )}
        {desktopState?.handoffRequired && (
          <div className="msg-row anim-in">
            <div className="msg-assistant desktop-handoff-wrap">
              <div className="browser-handoff-banner" role="alert" aria-live="polite">
                <div className="browser-handoff-head">
                  <strong>电脑操作需要人工接管</strong>
                  {desktopState.binding && (
                    <span>{desktopState.binding.appName}{desktopState.binding.title ? ` · ${desktopState.binding.title}` : ""}</span>
                  )}
                </div>
                <div className="browser-handoff-reason">
                  {desktopState.handoffReason || "请手动完成登录后点击“已完成，交还给 Agent”。"}
                </div>
                <div className="browser-handoff-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={resolvingDesktopHandoff}
                    onClick={() => void resolveDesktopHandoff("resume")}
                  >
                    已完成，交还给 Agent
                  </button>
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    disabled={resolvingDesktopHandoff}
                    onClick={() => void resolveDesktopHandoff("cancel")}
                  >
                    取消本次接管
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
        {isStreaming && !pendingApprovals.length && !chatEntries.some(e => e.role === "assistant" && e.isStreaming) && (
          <div className="msg-row"><LiveActivity label={isStopping ? "正在停止，等待当前操作收尾" : "正在执行"} /></div>
        )}
      </div>

      {/* 底部复合输入区（拖拽作用域收敛到 composer） */}
      <div
        className="composer-wrap"
        onFocusCapture={() => { if (sourceTask) setSourceTask(null); }}
        onDragEnter={handleComposerDragEnter}
        onDragOver={handleComposerDragOver}
        onDragLeave={handleComposerDragLeave}
        onDrop={handleComposerDrop}
      >
        <TaskReturn sessionId={activeSession?.id} />
        <TaskSourceReturn sessionId={activeSession?.id} />

        {/* 审批状态未就绪时：底部停靠区展示核对状态与重新检查，禁止提交，输入框草稿保留 */}
        {activeSession?.id && !loadingSessionData && approvalLoadState !== "idle" && approvalLoadState !== "ready" && (
          <div className="approval-dock-sync" role="status" aria-live="polite" data-approval-dock>
            <div>
              <strong>正在核对审批状态</strong>
              <p>
                {approvalLoadState === "error"
                  ? "暂时无法确认服务端待确认列表。发送、排队和审批已暂停，输入草稿已保留。"
                  : "确认完成前不会放行发送、排队或审批提交，输入草稿已保留。"}
              </p>
            </div>
            <button className="approval-sync-retry" onClick={recheckApprovals} type="button">
              重新检查
            </button>
          </div>
        )}

        {/* 单一审批停靠区：同一 approvalId 在整个应用中只挂载这一张可提交卡片 */}
        {!sourceTask && !loadingSessionData && approvalLoadState === "ready" && currentDockApproval && (
          <div
            className="approval-dock-wrap"
            ref={approvalDockRef}
            data-approval-dock
            role="region"
            aria-label={`当前待确认操作，共 ${dockApprovals.length} 项`}
          >
            <span className="approval-live-region" role="status" aria-live="polite">{announcement}</span>
            {dockApprovals.length > 1 && (
              <div className="approval-dock-bar">
                <span className="approval-dock-bar-title">共 {dockApprovals.length} 项操作待确认 · {dockPositionLabel}</span>
                <div className="approval-dock-bar-nav">
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    aria-label="上一项待确认"
                    disabled={dockApprovals.length <= 1}
                    onClick={() => {
                      const next = (safeDockIndex - 1 + dockApprovals.length) % dockApprovals.length;
                      setDockIndex(next);
                      focusDockApproval(dockApprovals[next].approvalId);
                    }}
                  >
                    <ChevronUp size={13} aria-hidden="true" />上一项
                  </button>
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    aria-label="下一项待确认"
                    disabled={dockApprovals.length <= 1}
                    onClick={() => {
                      const next = (safeDockIndex + 1) % dockApprovals.length;
                      setDockIndex(next);
                      focusDockApproval(dockApprovals[next].approvalId);
                    }}
                  >
                    下一项<ChevronDown size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}
            <PendingApprovalCard
              key={currentDockApproval.approvalId}
              approval={currentDockApproval}
              badgeText={
                dockPositionLabel
                  ? `${currentDockApproval.riskLevel} 待确认 · ${dockPositionLabel}`
                  : `${currentDockApproval.riskLevel} 等待确认`
              }
              submitting={Boolean(currentDockApproval.submitting)}
              scopeLabel={activeSession?.workspaceName}
              onResolveApproval={handleResolveDockApproval}
            />
          </div>
        )}
        {!sourceTask && historyJumps !== "hidden" && !loadingSessionData && !pendingApprovals.length && (
          <div className="history-jumps" role="group" aria-label="对话跳转">
            {historyJumps === "both" && (
              <button type="button" className="history-top" title="回到已加载消息的顶部" onClick={() => jumpInHistory(false)}>
                <ChevronUp size={14} />回到顶部
              </button>
            )}
            <button type="button" className="history-latest" onClick={() => jumpInHistory(true)}>
              <ChevronDown size={14} />回到最新
            </button>
          </div>
        )}
        {turnInput && (
          <TurnInputBar key={turnInput.sessionId} snapshot={turnInput} resolve={resolveTurnInput} />
        )}
        {backgroundWorkers.awaitingWorkers && !loadingSessionData && (
          <div className="background-workers" role="status" data-testid="background-workers">
            <LoaderCircle className="spin" size={14} />
            <span>主 Agent 已结束，{backgroundWorkers.activeCount} 个子 Agent 仍在后台运行</span>
            <small>终态以服务端任务记录为准；全部结束后队列才会继续</small>
            <button
              type="button"
              className="background-workers-stop"
              data-testid="background-workers-stop"
              disabled={stoppingBackgroundWorkers}
              title="停止全部后台子 Agent；结束后队列保持暂停，可手动继续。单个子 Agent 可在任务卡片里单独停止。"
              onClick={() => void stopBackgroundWorkers()}
            >
              {stoppingBackgroundWorkers ? <LoaderCircle className="spin" size={11} /> : <Square size={11} fill="currentColor" />}
              {stoppingBackgroundWorkers ? "正在停止" : "停止全部"}
            </button>
          </div>
        )}
        {messageQueue && messageQueue.items.length > 0 && (
          <MessageQueueBar key={messageQueue.sessionId} queue={messageQueue}
            turnId={streamingTurnId}
            pending={!!pendingApprovals.length}
            priorityPending={Boolean(pendingStopAndSend(turnInput))}
            waiting={backgroundWorkers.awaitingWorkers
              ? `等待 ${backgroundWorkers.activeCount} 个后台子 Agent 结束后发送`
              : undefined}
            onOpenTask={taskId => {
              rememberTaskFocus(taskId);
              window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId } }));
              setMainView("tasks");
            }}
            edit={editQueue} />
        )}
        {/* 电脑操作实时状态已收敛至输入框工具栏紧凑标签与不占布局空间的 Portal 详情浮层，避免状态切换引发消息视口与输入框跳动。 */}
        <div className={`composer-box ${isDraggingFiles ? "dragging" : ""} ${polish.mode === "busy" ? "is-polishing" : ""} ${polish.appliedPulse ? "polish-applied" : ""}`}>
          {/* 润色浮动状态提示与无辅助模型确认浮层（锚定输入舱外部右上方，0px 高度变化） */}
          <div
            className="polish-popover-host"
            ref={polish.popoverHostRef}
            onPointerEnter={polish.onFloatPointerEnter}
            onPointerLeave={polish.onFloatPointerLeave}
          >
            {polish.mode === "busy" && polish.floatVisible && (
              <div className="polish-float tone-ok" role="status" aria-live="polite">
                <span className="polish-float-text">润色中…</span>
                <button
                  type="button"
                  className="polish-float-act"
                  onClick={() => void polish.startPolish()}
                >
                  取消
                </button>
              </div>
            )}
            {polish.mode === "undo" && polish.floatVisible && (
              <div className={`polish-float tone-ok ${polish.floatClosing ? "is-closing" : ""}`} role="status" aria-live="polite">
                <span className="polish-float-text">已润色，原文已保留</span>
                <button
                  type="button"
                  className="polish-float-act"
                  onClick={() => polish.performUndo()}
                >
                  撤销
                </button>
                <button
                  type="button"
                  className="polish-float-close"
                  aria-label="关闭提示"
                  title="关闭（仍可点击撤销图标或按 Ctrl/Cmd+Z）"
                  onClick={() => polish.dismissFloat()}
                >
                  ×
                </button>
              </div>
            )}
            {polish.mode === "same" && polish.floatVisible && (
              <div className={`polish-float tone-same ${polish.floatClosing ? "is-closing" : ""}`} role="status" aria-live="polite">
                <span className="polish-float-text">✓ 原文已清晰，无需修改</span>
              </div>
            )}
            {polish.mode === "error" && polish.floatVisible && (
              <div className={`polish-float tone-error ${polish.floatClosing ? "is-closing" : ""}`} role="status" aria-live="polite">
                <span className="polish-float-text">{polish.errorReason}</span>
                {polish.errorBlocked ? (
                  <button
                    type="button"
                    className="polish-float-act"
                    onClick={() => polish.openModelSettings()}
                  >
                    去配置
                  </button>
                ) : (
                  <button
                    type="button"
                    className="polish-float-act"
                    onClick={() => void polish.startPolish()}
                  >
                    重试
                  </button>
                )}
                <button
                  type="button"
                  className="polish-float-close"
                  aria-label="关闭提示"
                  title="关闭提示"
                  onClick={() => polish.dismissFloat()}
                >
                  ×
                </button>
              </div>
            )}
            {polish.mode === "confirm_fallback" && (
              <div className="fallback-popover" role="dialog" aria-label="确认回退模型">
                <div className="fallback-title">尚未配置全局辅助模型</div>
                <div className="fallback-desc">
                  {activeHarness !== "creaone-native" && selectedHarnessModelSource !== "creaone" ? "当前为外部引擎原生模型，是否临时使用 CreaOne 已配置直连模型 " : "是否临时使用当前会话直连模型 "}
                  <code>
                    {polish.fallbackCandidate
                      ? `${polish.fallbackCandidate.providerName} · ${polish.fallbackCandidate.modelId}`
                      : "当前模型"}
                  </code>{" "}
                  {activeHarness !== "creaone-native" && selectedHarnessModelSource !== "creaone"
                    ? "进行本次润色？（不启动外部 CLI，不会静默切换）"
                    : "进行本次润色？（不会静默切换其他供应商）"}
                </div>
                <div className="fallback-actions">
                  <button
                    type="button"
                    className="polish-btn-sm primary"
                    onClick={() => polish.confirmFallbackOnce()}
                  >
                    仅本次使用
                  </button>
                  <button
                    type="button"
                    className="polish-btn-sm"
                    onClick={() => polish.confirmFallbackForSession()}
                  >
                    本会话使用
                  </button>
                  <button
                    type="button"
                    className="polish-btn-sm"
                    onClick={() => polish.openModelSettings()}
                  >
                    配置辅助模型
                  </button>
                  <button
                    type="button"
                    className="polish-btn-sm"
                    onClick={() => polish.dismissFallback()}
                  >
                    取消
                  </button>
                </div>
              </div>
            )}
            {polish.mode === "confirm_replace" && polish.pendingReplace && (
              <div className="fallback-popover polish-compare-popover" role="dialog" aria-label="确认润色替换">
                <div className="fallback-title">请确认润色结果</div>
                <div className="fallback-desc">{polish.pendingReplace.reason}</div>
                <div className="polish-compare-grid">
                  <div className="polish-compare-box">
                    <span className="polish-compare-label">原文</span>
                    <div className="polish-compare-text">{polish.pendingReplace.originalDraft}</div>
                  </div>
                  <div className="polish-compare-box candidate">
                    <span className="polish-compare-label">润色后</span>
                    <div className="polish-compare-text">{polish.pendingReplace.candidateText}</div>
                  </div>
                </div>
                <div className="fallback-actions">
                  <button
                    type="button"
                    className="polish-btn-sm primary"
                    onClick={() => polish.confirmPendingReplace()}
                  >
                    确认替换
                  </button>
                  <button
                    type="button"
                    className="polish-btn-sm"
                    onClick={() => polish.dismissPendingReplace()}
                  >
                    保留原文
                  </button>
                </div>
              </div>
            )}
          </div>
          {isDraggingFiles && (
            <div className="drop-overlay" aria-hidden="true">
              <span>松开以添加附件（图片 / 文档）</span>
            </div>
          )}
          {/* `/` 斜杠命令弹出面板 */}
          {slashPopoverVisible && (
            <div className="slash-popover" role="listbox" aria-label="斜杠命令与工作法菜单">
              <div className="slash-popover-head">
                {inSkillSubView ? (
                  <>
                    <span>⚡ 选择工作法 Skill（↑↓ 导航 · Enter/Tab 挂载 · Esc 返回）</span>
                    <button
                      type="button"
                      className="slash-back-btn"
                      onClick={() => {
                        setSlashSubView(null);
                        const nextText = nextInputAfterSlashBack(inputText, slashMenuState.source);
                        if (nextText !== inputText) setInputText(nextText);
                        setSlashActiveIndex(0);
                        textareaRef.current?.focus();
                      }}
                    >
                      ← 返回命令
                    </button>
                  </>
                ) : (
                  <span>斜杠命令 · 工作法 Skill（↑↓ 选择 · Enter/Tab 执行/挂载 · Esc 关闭）</span>
                )}
              </div>

              {inSkillSubView ? (
                filteredSlashSkills.length === 0 ? (
                  <div className="slash-empty">
                    {enabledSkills.length === 0
                      ? "暂无已启用的 Skill，可先在「设置 → 插件与技能」开启。"
                      : "未匹配到符合关键词的已启用 Skill。"}
                  </div>
                ) : (
                  <div className="slash-list" ref={slashListRef}>
                    {filteredSlashSkills.map((sk, idx) => (
                      <button
                        key={sk.id}
                        type="button"
                        role="option"
                        aria-selected={idx === clampedSlashIndex}
                        className={`slash-item ${idx === clampedSlashIndex ? "active" : ""}`}
                        onMouseEnter={() => setSlashActiveIndex(idx)}
                        onClick={() => handlePickSlashSkill(sk)}
                      >
                        <div className="slash-item-main">
                          <span className="slash-cmd">⚡ {sk.name}</span>
                          <span className="source-tag">
                            {resolveSceneMeta(sk.scene, scenes).shortLabel} · {sk.source}
                          </span>
                        </div>
                        <div className="slash-desc">
                          {sk.description || sk.contentMd.replace(/\s+/g, " ").slice(0, 72)}
                        </div>
                      </button>
                    ))}
                  </div>
                )
              ) : filteredSlashCommands.length + directSlashSkills.length === 0 ? (
                <div className="slash-empty">
                  未匹配到命令，可按 Esc 关闭或继续输入（支持 /compact、/skill、/new、/model、/mcp、/settings）
                </div>
              ) : (
                <div className="slash-list" ref={slashListRef}>
                  {filteredSlashCommands.map((cmd, idx) => (
                    <button
                      key={cmd.id}
                      type="button"
                      role="option"
                      aria-selected={idx === clampedSlashIndex}
                      className={`slash-item ${idx === clampedSlashIndex ? "active" : ""}`}
                      onMouseEnter={() => setSlashActiveIndex(idx)}
                      onClick={() => executeSlashCommand(cmd.id)}
                    >
                      <div className="slash-item-main">
                        <span className="slash-cmd">{cmd.id}</span>
                        <span className="slash-title">{cmd.title}</span>
                        <span className="slash-badge">{cmd.badge}</span>
                      </div>
                      <div className="slash-desc">{cmd.desc}</div>
                    </button>
                  ))}
                  {directSlashSkills.map((sk, skillIdx) => {
                    const idx = filteredSlashCommands.length + skillIdx;
                    return (
                      <button
                        key={sk.id}
                        type="button"
                        role="option"
                        aria-selected={idx === clampedSlashIndex}
                        className={`slash-item ${idx === clampedSlashIndex ? "active" : ""}`}
                        onMouseEnter={() => setSlashActiveIndex(idx)}
                        onClick={() => handlePickSlashSkill(sk)}
                      >
                        <div className="slash-item-main">
                          <span className="slash-cmd">⚡ {sk.name}</span>
                          <span className="source-tag">
                            {resolveSceneMeta(sk.scene, scenes).shortLabel} · {sk.source}
                          </span>
                        </div>
                        <div className="slash-desc">
                          {sk.description || sk.contentMd.replace(/\s+/g, " ").slice(0, 72)}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* 多 Agent 编排缺失引擎预检拦截交互面板 */}
          {preflightBlocker && (
            <div className="orch-preflight-blocker" role="alert">
              <div className="orch-preflight-head">
                <strong>⚠ 部分编排角色引擎未就绪，已拦截本次启动</strong>
                <button
                  type="button"
                  className="composer-edit-cancel"
                  onClick={() => setPreflightBlocker(null)}
                >
                  关闭
                </button>
              </div>
              <div className="orch-preflight-desc">
                为保证分工结果符合预期，CreaOne 不会静默替换您配置的引擎。以下角色当前不可用或尚未登录认证：
              </div>
              <div className="orch-preflight-missing">
                {preflightBlocker.result.missing.map((item) => {
                  const roleMeta = orchestrationRoleMeta(
                    item.role,
                    orchestrationImplementationMode(orchestrationProfile)
                  );
                  return (
                    <div key={`${item.role}-${item.harnessId}`} className="orch-preflight-missing-item">
                      <span className="orch-preflight-role">
                        <WorkflowIcon role={item.role} /> {roleMeta.label}
                      </span>
                      <span className="source-tag">{item.name || item.harnessId}</span>
                      <span className="orch-preflight-reason">{item.reason}</span>
                    </div>
                  );
                })}
              </div>
              <div className="orch-preflight-actions">
                <button
                  type="button"
                  className="btn btn-subtle"
                  disabled={orchestrating}
                  onClick={() => {
                    setPreflightBlocker(null);
                    openSettings("orchestration");
                  }}
                >
                  ⚙ 去设置调整
                </button>
                <button
                  type="button"
                  className="btn btn-accent"
                  disabled={orchestrating}
                  onClick={() =>
                    void launchOrchestration(preflightBlocker.prompt, preflightBlocker.mode, true)
                  }
                >
                  {orchestrating ? "启动中…" : "⚡ 本次临时回退为 CreaOne 内置并启动"}
                </button>
              </div>
            </div>
          )}

          {/* 轻量「协同编排」启动条：模式选择 + 4 角色就绪预览 */}
          {orchestrateBarOpen && (
            <div className="orch-launch-bar">
              <div className="orch-launch-head">
                <div className="orch-launch-title">
                  <span>⚡ 多 Agent 闭环协同编排</span>
                  <div className="orch-mode-pills" role="group" aria-label="编排执行模式">
                    {WORKFLOW_MODE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`orch-mode-pill ${orchestrateMode === opt.id ? "active" : ""}`}
                        onClick={() => setOrchestrateMode(opt.id)}
                        title={opt.description}
                      >
                        {opt.shortLabel}
                      </button>
                    ))}
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className="composer-edit-cancel"
                    onClick={() => openSettings("orchestration")}
                  >
                    ⚙ 编排规则
                  </button>
                  <button
                    type="button"
                    className="composer-edit-cancel"
                    onClick={() => setOrchestrateBarOpen(false)}
                  >
                    收起
                  </button>
                </div>
              </div>

              <div className="orch-launch-roles">
                {resolveModeRequiredRoles(
                  orchestrateMode,
                  orchestrationImplementationMode(orchestrationProfile)
                ).map((roleId) => {
                  const roleMeta = orchestrationRoleMeta(
                    roleId,
                    orchestrationImplementationMode(orchestrationProfile)
                  );
                  const cfg = orchestrationProfile.roles[roleId];
                  const hInfo = harnesses.find((h) => h.id === cfg.harnessId);
                  const hMeta = resolveHarnessDisplayMeta(cfg.harnessId, harnesses);
                  const ready = Boolean(hInfo?.available && hInfo?.authenticated);
                  const dotCls = ready ? "ready" : hInfo?.available ? "unauth" : "offline";
                  return (
                    <span
                      key={roleId}
                      className="orch-launch-role-chip"
                      title={`${roleMeta.label} -> ${hMeta.name}${cfg.modelId ? ` (${cfg.modelId})` : ""}${hInfo?.reason ? `\n${hInfo.reason}` : ""}`}
                    >
                      <span className={`harness-dot ${dotCls}`} />
                      <span>
                        {roleMeta.shortLabel}: {hMeta.shortLabel}
                      </span>
                    </span>
                  );
                })}
                <button
                  type="button"
                  className="btn btn-accent"
                  style={{ marginLeft: "auto", padding: "3px 10px", fontSize: "var(--ui-font-detail)" }}
                  disabled={
                    runtimeStatus !== "online" ||
                    orchestrating ||
                    isStreaming ||
                    hasActiveWorkflow ||
                    (orchestrateMode !== "review_only" && !inputText.trim())
                  }
                  onClick={() => void launchOrchestration(composeMessageWithQuotes(inputText, replyQuotes), orchestrateMode)}
                >
                  {orchestrating ? "预检中…" : "⚡ 发起闭环编排"}
                </button>
              </div>
            </div>
          )}

          {/* 历史消息编辑回填提示条 */}
          {editingMessageMeta && (
            <div className="composer-edit-banner">
              <span className="composer-edit-text">
                ✏️ 正在编辑历史消息（发送后将作为新指令提交）
                {editingMessageMeta.preview ? `：${editingMessageMeta.preview}` : ""}
              </span>
              <button
                type="button"
                className="composer-edit-cancel"
                onClick={handleCancelEditMessage}
              >
                取消编辑
              </button>
            </div>
          )}

          {/* 个人办公空间选择外部编码引擎时的轻量提示 */}
          {showPersonalHarnessHint && (
            <div className="composer-harness-hint">
              <span>
                💡 当前外部引擎（{activeHarnessMeta.shortLabel}）未接入 CreaOne 的办公文档导出与工作浏览器工具通道；如需处理表格、Word 或网页任务，可切回 CreaOne 内置。
              </span>
              <button
                type="button"
                className="composer-harness-hint-btn"
                disabled={isStreaming || switchingHarness}
                onClick={() => void switchSessionHarness("creaone-native")}
              >
                切回内置
              </button>
            </div>
          )}

          {(selectedSkill || pendingToolGroups.length > 0) && (
            <div className="composer-tags">
              {selectedSkill && (
                <span className="tag-chip skill">
                  ⚡ {selectedSkill.name}
                  <button type="button" onClick={() => setSelectedSkillId(null)} title="取消该 Skill">
                    ✕
                  </button>
                </span>
              )}
              {pendingToolGroups.map((id) => (
                <span key={id} className="tag-chip toolgroup" title="只在下一次发送时加载">
                  🧰 {toolGroupLabels[id]}
                  <button
                    type="button"
                    disabled={isStreaming}
                    aria-label={`取消按需加载${toolGroupLabels[id]}`}
                    onClick={() => togglePendingToolGroup(id)}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}

          {replyTarget && (
            <div className="composer-reply-target" role="group" aria-label="回复引用">
              <CornerDownRight size={14} aria-hidden="true" />
              <span className="composer-reply-target-copy">
                <strong>回复 {replyTarget.role === "assistant" ? "Bot" : "用户"}</strong>
                <small>{replyTarget.excerpt}</small>
              </span>
              <button type="button" className="composer-reply-target-cancel" aria-label="取消回复引用"
                title="取消回复引用（保留已输入正文）" onClick={() => setReplyTarget(null)}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}
          {/* Agent 回复引用卡片：独立于正文，不把选区写成输入框里的原始 Markdown */}
          {hasReplyQuotes && (
            <div className="composer-quote-reveal">
              <div className="composer-quote-reveal-inner">
                <div className="composer-quotes" role="group" aria-label="已引用的 Agent 回复">
                  {replyQuotes.map((quote, index) => (
                    <div className="composer-quote-card" key={quote.id}>
                      <span className="composer-quote-icon" aria-hidden="true">
                        <Quote size={15} />
                      </span>
                      <div className="composer-quote-body">
                        <div className="composer-quote-head">
                          <span>引用 Agent 回复</span>
                          {quote.truncated && <span className="composer-quote-badge">已截断</span>}
                        </div>
                        <p>{quote.text}</p>
                      </div>
                      <button
                        type="button"
                        className="composer-quote-remove"
                        aria-label={`移除第 ${index + 1} 条引用`}
                        title="移除引用"
                        onClick={() => removeReplyQuote(quote.id)}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* 附件草稿预览条：图片缩略图 + 文档 chip */}
          {attachments.length > 0 && (
            <div className="composer-attachments" aria-label="待发送附件列表">
              {attachments.map((att) => {
                const previewSrc =
                  att.kind === "image"
                    ? att.previewUrl ||
                      (activeSession?.id && isServerAttachmentId(att.id)
                        ? attachmentImageUrls[att.id]
                        : undefined)
                    : undefined;
                return (
                  <AttachmentThumb
                    key={att.id}
                    attachment={att}
                    previewSrc={previewSrc}
                    onPreview={handlePreviewDraftImage}
                    onRemove={removeAttachment}
                    onRetry={(id) => void retryAttachment(id)}
                  />
                );
              })}
            </div>
          )}

          <div className="composer-input-row">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={FILE_INPUT_ACCEPT}
              style={{ display: "none" }}
              onChange={(e) => {
                handleFilesSelected(e.target.files);
                e.target.value = "";
              }}
            />
            <textarea
              ref={textareaRef}
              className="composer-input"
              aria-label="任务指令"
              title={
                composerDraftOnlyHint
                  ? `${composerDraftOnlyHint.replace(/…$/u, "")}，不会自动发送或作为审批答复`
                  : isStreaming
                  ? steeringSupported
                    ? guideShortcutLabel
                      ? `${guideShortcutLabel} 引导本轮；Enter 加入下一轮队列；Shift + Enter 换行`
                      : "Enter 加入下一轮队列；Shift + Enter 换行"
                    : guideShortcutLabel
                      ? `当前引擎不支持中途引导；Enter 或 ${guideShortcutLabel} 加入下一轮队列；Shift + Enter 换行`
                      : "当前引擎不支持中途引导；Enter 加入下一轮队列；Shift + Enter 换行"
                  : "Enter 发送，Shift + Enter 换行，支持拖入或粘贴文件"
              }
              value={inputText}
              onChange={(e) => handleInputChange(e.target.value)}
              onKeyDownCapture={polish.onTextareaKeyDownCapture}
              onKeyDown={handleKeyDown}
              onCompositionStart={polish.onCompositionStart}
              onCompositionEnd={polish.onCompositionEnd}
              onPointerDown={polish.onTextareaPointerDown}
              onPaste={handlePaste}
              placeholder={
                composerDraftOnlyHint && !loadingSessionData
                  ? composerDraftOnlyHint
                  : orchestrateBarOpen
                    ? "描述要交给多个 Agent 协作的任务…"
                  : isStreaming
                    ? steeringSupported
                      ? guideShortcutLabel
                        ? `输入引导或下一轮要求；${guideShortcutLabel} 引导本轮，Enter 排队…`
                        : "输入引导或下一轮要求；Enter 加入下一轮队列…"
                      : "输入补充任务，按 Enter 加入下一轮…"
                  : boundBot
                    ? `和 ${boundBot.name} 对话…`
                    : "输入任务，拖入文件，或按 / 选择命令"
              }
            />
          </div>

          {composerBudget.sendBlocked && (
            <div className="composer-budget-warning" role="alert">
              {composerBudget.truncatedRecovery ? (
                <>
                  <span>
                    {composerBudget.missingChars > 0
                      ? `检测到上次保存时草稿发生截断（原 ${composerBudget.truncatedFromLength?.toLocaleString()} 字，当前 ${composerBudget.bodyLength.toLocaleString()} 字，缺失 ${composerBudget.missingChars.toLocaleString()} 字），已锁定发送防止误发残缺指令。`
                      : `检测到上次保存时草稿曾发生截断（原 ${composerBudget.truncatedFromLength?.toLocaleString()} 字，当前 ${composerBudget.bodyLength.toLocaleString()} 字），尚未核对，已锁定发送防止误发残缺指令。`}
                  </span>
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    onClick={() => composerTextStore.acknowledgeTruncation(draftKeyForSession(activeDraftSessionId))}
                  >
                    已核对，解除锁定
                  </button>
                </>
              ) : (
                <>
                  <span>
                    正文超出 {composerBudget.overflow.toLocaleString()} 个字符单位（当前 {Math.max(composerBudget.bodyLength, composerBudget.composedLength).toLocaleString()} / {composerBudget.limit.toLocaleString()}），已保留完整内容
                    {composerBudget.memoryOnly ? "（当前仅保存在内存中，关闭窗口前请缩短或转为附件）" : ""}。
                  </span>
                  {reusableConverted ? (
                    <span className="composer-budget-confirm">
                      <span>
                        已存在对应的就绪附件 <code>{reusableConverted.fileName}</code>，可直接使用，无需重复上传。
                      </span>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => {
                          const key = draftKeyForSession(activeSessionIdRef.current);
                          const hit = longTextConvertRegistry.findReusable(key, composerTextStore.getText(key), rawAttachments);
                          if (!hit) return;
                          longTextConvertRegistry.consume(key);
                          setConvertRegistryVersion((v) => v + 1);
                          setPendingLongTextConvert(null);
                          composerTextStore.setText(key, hit.suggestedPrompt);
                          pushToast("已复用已有附件，请核对后发送");
                        }}
                      >
                        使用已有附件
                      </button>
                    </span>
                  ) : !pendingLongTextConvert ? (
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={convertingLongText}
                      onClick={() => setPendingLongTextConvert(buildLongTextAttachmentConversion(inputText))}
                    >
                      长文转附件
                    </button>
                  ) : (
                    <span className="composer-budget-confirm">
                      <span>
                        将完整正文保存为 <code>{pendingLongTextConvert.fileName}</code>（{Math.max(1, Math.round(pendingLongTextConvert.byteSize / 1024))} KB），并保留提示：{pendingLongTextConvert.suggestedPrompt.slice(0, 48)}
                      </span>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={convertingLongText}
                        onClick={() => {
                          if (convertingLongTextRef.current || convertingLongText) return;
                          const plan = pendingLongTextConvert;
                          const originText = plan.content;
                          const initialDraftKey = draftKeyForSession(activeSessionIdRef.current);
                          if (activeEditCopy) {
                            pushToast("请先取消历史消息编辑，再将超长普通草稿转为附件", "info");
                            return;
                          }
                          // H05：按跨会话注册表复用已上传就绪附件，避免切换会话返回后重复上传同一内容。
                          const prior = longTextConvertRegistry.findReusable(initialDraftKey, originText, attachments);
                          if (prior) {
                            if (composerTextStore.getText(initialDraftKey) === originText) {
                              longTextConvertRegistry.consume(initialDraftKey);
                              setConvertRegistryVersion((v) => v + 1);
                              setPendingLongTextConvert(null);
                              composerTextStore.setText(initialDraftKey, prior.suggestedPrompt);
                              pushToast("已复用已有附件，请核对后发送");
                            }
                            return;
                          }
                          if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
                            pushToast(`附件已满（最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个），请先移除一个附件再转换，正文已完整保留`, "error");
                            return;
                          }
                          const file = new File([originText], plan.fileName, { type: "text/plain;charset=utf-8" });
                          convertingLongTextRef.current = true;
                          setConvertingLongText(true);
                          void enqueueAttachmentFiles([file]).then((result) => {
                            if (!result.ok || result.readyIds.length !== 1) {
                              pushToast(
                                result.rejectedByLimit > 0
                                  ? `附件已满（最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个），正文已完整保留`
                                  : "附件上传失败，正文已完整保留，请检查连接后重试",
                                "error",
                              );
                              return;
                            }
                            longTextConvertRegistry.record({
                              draftKey: result.draftKey,
                              content: originText,
                              attachmentId: result.readyIds[0],
                              fileName: plan.fileName,
                              suggestedPrompt: plan.suggestedPrompt,
                              byteSize: plan.byteSize,
                            });
                            setConvertRegistryVersion((v) => v + 1);
                            const currentKey = draftKeyForSession(activeSessionIdRef.current);
                            const currentText = composerTextStore.getText(result.draftKey);
                            if (currentKey !== result.draftKey || currentText !== originText) {
                              pushToast("正文或会话已变更，附件已保留但未自动覆盖当前输入框", "info");
                              return;
                            }
                            longTextConvertRegistry.consume(result.draftKey);
                            setConvertRegistryVersion((v) => v + 1);
                            setPendingLongTextConvert(null);
                            composerTextStore.setText(result.draftKey, plan.suggestedPrompt);
                            pushToast("已将完整正文转为附件，请核对后发送");
                          }).catch(() => {
                            pushToast("附件转换失败，正文已完整保留", "error");
                          }).finally(() => {
                            convertingLongTextRef.current = false;
                            setConvertingLongText(false);
                          });
                        }}
                      >
                        {convertingLongText ? "转换中…" : "确认转附件"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-subtle btn-sm"
                        disabled={convertingLongText}
                        onClick={() => setPendingLongTextConvert(null)}
                      >
                        取消
                      </button>
                    </span>
                  )}
                </>
              )}
            </div>
          )}

          {isStreaming && !isStopping && shouldQueue && (steeringSupported || hasActiveWorkflow || messageQueue?.paused || inputText.trim() || hasAttachments) && (
            <div className="composer-key-hint">
              {hasActiveWorkflow ? "编排执行中" : !steeringSupported ? "当前引擎不支持引导"
                : hasAttachments ? "附件只能排队" : selectedSkillId || inputText.trim().startsWith("/")
                  ? "技能和命令不支持本轮引导"
                  : turnInput?.turn?.guidanceReady === false ? "引擎尚未就绪"
                  : guideShortcutLabel ? `${guideShortcutLabel} 引导本轮` : "引导本轮"}
              {" · Enter 排队"}{messageQueue?.paused && "（队列已暂停）"}
            </div>
          )}
          <div className="composer-bar">
            <div className="composer-tools">
              <div className="composer-tools-row">
              {/* 触点 1：「+」聚合菜单（附件 / 按需工具 / 协同编排 / 快捷命令） */}
              <div className="composer-plus-wrap" ref={plusPopoverWrapRef}>
                <button
                  type="button"
                  className={`composer-attach-btn composer-plus-btn ${plusPopoverOpen ? "open" : ""}`}
                  aria-label="添加附件或按需工具"
                  aria-haspopup="menu"
                  aria-expanded={plusPopoverOpen}
                  title="添加附件、挂载按需工具组、发起协同编排或使用斜杠命令"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPermPopoverOpen(false);
                    setPendingFullConfirm(false);
                    setModelPopoverOpen(false);
                    setPlusPopoverOpen((v) => !v);
                  }}
                >
                  <Plus size={16} strokeWidth={2} />
                  {(pendingToolGroups.length > 0 || orchestrateBarOpen) && (
                    <span className="composer-plus-indicator" aria-hidden="true" />
                  )}
                </button>

                {plusPopoverOpen && (
                  <div
                    className="composer-plus-popover"
                    role="menu"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setPlusPopoverOpen(false);
                        textareaRef.current?.focus();
                      }
                    }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="composer-plus-item"
                      disabled={attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE}
                      onClick={() => {
                        setPlusPopoverOpen(false);
                        fileInputRef.current?.click();
                      }}
                    >
                      <span className="composer-plus-item-l">
                        <Paperclip size={14} />
                        <span>{attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE ? `最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件` : "添加文件或截图"}</span>
                      </span>
                      <span className="composer-plus-hint">拖拽/粘贴</span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      className={`composer-plus-item ${orchestrateBarOpen ? "active" : ""}`}
                      aria-expanded={orchestrateBarOpen}
                      onClick={() => {
                        setPlusPopoverOpen(false);
                        setOrchestrateBarOpen((v) => !v);
                        textareaRef.current?.focus();
                      }}
                    >
                      <span className="composer-plus-item-l">
                        <Workflow size={14} />
                        <span>{orchestrateBarOpen ? "关闭协同编排" : "开启协同编排"}</span>
                      </span>
                      <span className="composer-plus-hint">/orchestrate</span>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      className="composer-plus-item"
                      onClick={() => {
                        setPlusPopoverOpen(false);
                        setSlashDismissed(false);
                        setSlashSubView(null);
                        setSlashActiveIndex(0);
                        setSlashManualOpen(true);
                        textareaRef.current?.focus();
                      }}
                    >
                      <span className="composer-plus-item-l">
                        <CodeXml size={14} />
                        <span>斜杠命令与技能</span>
                      </span>
                      <span className="composer-plus-hint">/</span>
                    </button>

                    <div className="composer-plus-divider" />
                    <div className="composer-plus-section-head">
                      <Wrench size={12} />
                      <span>按需工具组</span>
                      {pendingToolGroups.length > 0 && (
                        <span className="composer-plus-count">{pendingToolGroups.length}</span>
                      )}
                    </div>
                    <ToolGroupOptionsList disabled={isStreaming} />
                  </div>
                )}
              </div>

              {/* 触点 2：「引擎 · 模型」合一触发器（点击弹出左引擎 / 右模型双栏联动浮层） */}
              <div className="composer-model-wrap" ref={modelPopoverWrapRef}>
                <button
                  type="button"
                  className={`composer-model-trigger composer-engine-model-trigger tone-${activeHarnessMeta.badgeTone} ${modelPopoverOpen ? "open" : ""}`}
                  disabled={switchingHarness}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPlusPopoverOpen(false);
                    setPermPopoverOpen(false);
                    setPendingFullConfirm(false);
                    if (needsModel && activeHarness === "creaone-native" && harnesses.length <= 1) {
                      openSettings("models");
                    } else {
                      setModelPopoverOpen((v) => !v);
                    }
                  }}
                  title={
                    activeHarness !== "creaone-native"
                      ? [
                          ...formatComposerModelParts({
                            engineLabel: `${activeHarnessMeta.name}${activeHarnessInfo.version ? ` (${activeHarnessInfo.version})` : ""}`,
                            model: selectedSharedConnection
                              ? (selectedHarnessModelId || "默认模型")
                              : (selectedExternalModelOption?.label || selectedHarnessModelId || "默认模型"),
                            modelId: selectedHarnessModelId || undefined,
                            provider: selectedSharedConnection?.providerName,
                            connection: selectedSharedConnection?.name,
                          }).tooltipLines,
                          supportedReasoningLevels.length > 0 ? `思考等级：${REASONING_LABELS[reasoningLevel]}` : "",
                          currentModelContextResolution
                            ? formatContextWindowTooltip(currentModelContextResolution)
                            : ""
                        ]
                          .filter(Boolean)
                          .join("\n")
                      : selectedModelMeta
                        ? [
                            ...formatComposerModelParts({
                              engineLabel: activeHarnessMeta.name,
                              model: selectedModelMeta.triggerLabel,
                              modelId: selectedModelMeta.modelId,
                              provider: selectedModelMeta.providerName,
                              isRoutingGroup: selectedModelMeta.isRoutingGroup,
                              isMagpie: selectedModelMeta.isMagpieProvider,
                            }).tooltipLines,
                            supportedReasoningLevels.length > 0 ? `思考等级：${REASONING_LABELS[reasoningLevel]}` : "",
                            formatContextWindowTooltip(selectedModelMeta.contextResolution, {
                              offlineEstimated: selectedModelMeta.offlineEstimated
                            })
                          ]
                            .filter(Boolean)
                            .join("\n")
                        : "点击切换 Agent 引擎或配置模型"
                  }
                >
                  <span
                    className={`harness-dot ${
                      activeHarnessInfo.available
                        ? activeHarnessInfo.authenticated
                          ? "ready"
                          : "unauth"
                        : "offline"
                    }`}
                  />
                  <span className="engine-model-engine">
                    {activeHarness === "creaone-native" ? "内置" : activeHarnessMeta.shortLabel}
                  </span>
                  <span className="engine-model-sep" aria-hidden="true">·</span>
                  {activeHarness !== "creaone-native" ? (
                    <>
                      <span className="model-trigger-name">
                        {selectedNativeModelMissing
                          ? "模型不可用"
                          : selectedSharedModelMissing
                            ? "共享模型不可用"
                            : selectedSharedConnection
                              ? (() => {
                                const parts = formatComposerModelParts({
                                  model: selectedHarnessModelId || "默认模型",
                                  provider: selectedSharedConnection.providerName,
                                  connection: selectedSharedConnection.name,
                                });
                                return (
                                  <>
                                    <span className="model-trigger-model">{parts.modelText}</span>
                                    {parts.providerText && (
                                      <span className="model-trigger-provider">
                                        <span className="model-trigger-provider-sep" aria-hidden="true"> · </span>
                                        {parts.providerText}
                                      </span>
                                    )}
                                  </>
                                );
                              })()
                              : <span className="model-trigger-model">{selectedExternalModelOption?.label || selectedHarnessModelId || "默认模型"}</span>}
                      </span>
                      <span className="model-trigger-ctx">
                        {formatContextWindowTag(
                          selectedExternalModelOption?.contextWindow ?? safeContextWindow
                        )}
                      </span>
                    </>
                  ) : selectedModelMeta ? (
                    <>
                      {(() => {
                        const parts = formatComposerModelParts({
                          model: selectedModelMeta.triggerLabel,
                          provider: selectedModelMeta.providerName,
                          isRoutingGroup: selectedModelMeta.isRoutingGroup,
                          isMagpie: selectedModelMeta.isMagpieProvider,
                        });
                        return (
                          <span className="model-trigger-name">
                            <span className="model-trigger-model">{parts.modelText}</span>
                            {parts.providerText && (
                              <span className="model-trigger-provider">
                                <span className="model-trigger-provider-sep" aria-hidden="true"> · </span>
                                {parts.providerText}
                              </span>
                            )}
                          </span>
                        );
                      })()}
                      <span className="model-trigger-ctx">
                        {selectedModelMeta.contextWindowTag}
                        {selectedModelMeta.contextResolution.conflict ? " ⚠" : ""}
                      </span>
                    </>
                  ) : (
                    <span className="model-trigger-name">配置模型</span>
                  )}
                  <ChevronDown className="model-trigger-caret" size={12} />
                </button>

                {modelPopoverOpen && (
                  <div
                    className="composer-model-popover dual-pane"
                    role="dialog"
                    aria-label="选择 Agent 引擎与模型"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setModelPopoverOpen(false);
                        textareaRef.current?.focus();
                      }
                    }}
                  >
                    <div className="dual-em-body">
                      {/* 左栏：Agent 引擎列表 */}
                      <div className="dual-em-left" data-testid="dual-em-left">
                        <div className="dual-em-caption">选择 Agent</div>
                        {harnessChoiceGroups.map((group) => (
                          <React.Fragment key={group.key}>
                            <div className="harness-choice-group-label">{group.label}</div>
                            {group.items.map((h) => {
                              const isCur = h.id === activeHarness;
                              const isBrowsing = h.id === browsingHarnessId;
                              const dotCls = h.available ? (h.authenticated ? "ready" : "unauth") : "offline";
                              const statusText = !h.available
                                ? "不可用"
                                : !h.authenticated
                                  ? "未登录"
                                  : h.version && h.version !== "builtin"
                                    ? `v${h.version}`
                                    : "就绪";
                              return (
                                <button
                                  key={h.id}
                                  type="button"
                                  className={`dual-em-engine-item ${isBrowsing ? "browsing" : ""} ${!h.available ? "disabled" : ""}`}
                                  onClick={() => setBrowsingHarnessId(h.id)}
                                >
                                  <span className="dual-em-engine-row">
                                    <span className="dual-em-engine-name">
                                      <span className={`harness-dot ${dotCls}`} />
                                      <span>{h.id === "creaone-native" ? "CreaOne 内置" : h.name}</span>
                                    </span>
                                    {isCur && <span className="dual-em-cur-badge">当前</span>}
                                  </span>
                                  <span className="dual-em-engine-sub">{statusText}</span>
                                </button>
                              );
                            })}
                          </React.Fragment>
                        ))}
                      </div>

                      {/* 右栏：联动模型列表 */}
                      <div className="dual-em-right">
                        <div className="model-popover-head">
                          <input
                            ref={modelSearchInputRef}
                            type="text"
                            className="form-input model-popover-search"
                            value={modelSearchQuery}
                            onChange={(e) => setModelSearchQuery(e.target.value)}
                            placeholder={
                              browsingHarnessId !== "creaone-native"
                                ? `搜索 CreaOne 或 ${browsingHarnessMeta.shortLabel} 模型…`
                                : "搜索模型名称、路由组或供应商…"
                            }
                          />
                        </div>

                        {browsingHarnessId === activeHarness && supportedReasoningLevels.length > 0 && (
                          <div className="model-popover-reasoning" role="group" aria-label="思考等级">
                            <span className="model-popover-reasoning-label">思考等级</span>
                            <div className="model-popover-reasoning-pills">
                              {(["auto", ...supportedReasoningLevels] as ReasoningLevel[]).map((level) => {
                                const active = reasoningLevel === level;
                                return (
                                  <button
                                    key={level}
                                    type="button"
                                    aria-pressed={active}
                                    className={`model-popover-reasoning-pill ${active ? "active" : ""}`}
                                    title={REASONING_OPTION_LABELS[level]}
                                    onClick={() => setReasoningLevel(level)}
                                  >
                                    {REASONING_LABELS[level]}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {!browsingHarnessInfo.available || !browsingHarnessInfo.authenticated ? (
                          <div className="model-popover-empty">
                            <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)", lineHeight: 1.6 }}>
                              {browsingHarnessInfo.reason || `尚未检测到可用的 ${browsingHarnessMeta.shortLabel}，请前往设置安装并完成认证。`}
                            </div>
                            <button
                              type="button"
                              className="btn btn-accent"
                              style={{ padding: "5px 10px", fontSize: "var(--ui-font-sm)" }}
                              onClick={() => {
                                setModelPopoverOpen(false);
                                openSettings("harnesses");
                              }}
                            >
                              前往设置 → Agent 引擎
                            </button>
                          </div>
                        ) : browsingHarnessId !== "creaone-native" ? (
                          <>
                            <button
                              type="button"
                              className={`composer-model-opt composer-model-follow-default ${
                                activeHarness === browsingHarnessId && selectedHarnessModelSource === "default" ? "active" : ""
                              }`}
                              disabled={isStreaming || switchingHarness}
                              onClick={() => {
                                const targetId = browsingHarnessId;
                                selectEngineAndModel({
                                  targetHarnessId: targetId,
                                  options: { modelSource: "default" },
                                  applyLocalModel: () => setSelectedHarnessModelId(targetId, "", "", "default")
                                });
                              }}
                            >
                              <div className="model-opt-left">
                                <div className="model-opt-title">
                                  <span className="model-opt-name">跟随 Agent 默认</span>
                                </div>
                                <div className="model-opt-sub">
                                  由 {browsingHarnessMeta.shortLabel} 原生配置决定，下一轮自动使用最新模型
                                </div>
                              </div>
                              <div className="model-opt-right">
                                {activeHarness === browsingHarnessId && selectedHarnessModelSource === "default" && (
                                  <span className="model-check">✓</span>
                                )}
                              </div>
                            </button>

                            {activeHarness === browsingHarnessId && selectedNativeModelMissing && (
                              <div className="model-popover-empty">
                                <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--amber)" }}>
                                  固定模型「{selectedHarnessModelId}」已不在当前清单中。请重选模型，或改为跟随 Agent 默认。
                                </div>
                              </div>
                            )}
                            {activeHarness === browsingHarnessId && selectedSharedModelMissing && (
                              <div className="model-popover-empty">
                                <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--amber)" }}>
                                  共享模型「{selectedHarnessModelId}」已不在所选连接的清单中。请重选模型或连接。
                                </div>
                              </div>
                            )}

                            {(browsingHarnessInfo.models ?? []).length === 0 && browsingSharedConnections.length === 0 ? (
                              <div className="model-popover-empty">
                                <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)" }}>
                                  未检测到 {browsingHarnessMeta.shortLabel} 预置模型清单，可直接使用默认配置。
                                </div>
                                <button
                                  type="button"
                                  className="btn btn-accent"
                                  style={{ padding: "5px 10px", fontSize: "var(--ui-font-sm)" }}
                                  onClick={() => {
                                    setModelPopoverOpen(false);
                                    openSettings("harnesses");
                                  }}
                                >
                                  配置 {browsingHarnessMeta.shortLabel}
                                </button>
                              </div>
                            ) : browsingExternalModels.length === 0 && browsingSharedConnections.length === 0 ? (
                              <div className="model-popover-empty">
                                <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>
                                  未匹配到相关模型，请尝试其他关键词。
                                </div>
                              </div>
                            ) : (
                              <div className="model-popover-list">
                                {browsingSharedConnections.length > 0 && (
                                  <section
                                    className="model-source-section"
                                    data-model-source="creaone"
                                    aria-label="CreaOne 模型"
                                  >
                                    <div className="model-source-head">
                                      <span className="model-source-title">CreaOne 模型</span>
                                      <span className="model-source-hint">密钥留在本机</span>
                                    </div>
                                    {browsingOpenCodeSharedVersionBlocked && (
                                      <div className="model-popover-empty" style={{ padding: "4px 8px" }}>
                                        <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--amber)" }}>
                                          {browsingOpenCodeSharedVersionError}
                                        </div>
                                      </div>
                                    )}
                                    {browsingSharedConnections.map(({ connection, models: connectionModels }) => (
                                      <div className="model-group" key={connection.id}>
                                        <div className="model-group-label">
                                          {connection.automatic
                                            ? `${connection.providerName} · ${connection.upstreamProtocol && connection.upstreamProtocol !== connection.protocol ? "自动转换" : "直连"}`
                                            : `${connection.name} · ${connection.providerName}`}
                                        </div>
                                        {connectionModels.map(modelId => {
                                          const active = activeHarness === browsingHarnessId &&
                                            selectedHarnessModelSource === "creaone" &&
                                            selectedHarnessProviderId === connection.id &&
                                            selectedHarnessModelId === modelId;
                                          return (
                                            <button
                                              key={connection.id + ":" + modelId}
                                              type="button"
                                              disabled={browsingOpenCodeSharedVersionBlocked || (browsingHarnessId !== activeHarness && (isStreaming || switchingHarness))}
                                              className={`composer-model-opt ${active ? "active" : ""}`}
                                              onClick={() => {
                                                if (browsingOpenCodeSharedVersionBlocked) return;
                                                const targetId = browsingHarnessId;
                                                selectEngineAndModel({
                                                  targetHarnessId: targetId,
                                                  modelId,
                                                  options: { providerId: connection.id, modelSource: "creaone" },
                                                  applyLocalModel: () => setSelectedHarnessModelId(targetId, modelId, connection.id, "creaone")
                                                });
                                              }}
                                            >
                                              <div className="model-opt-left">
                                                <div className="model-opt-title">
                                                  <span className="routing-badge">CreaOne</span>
                                                  <span className="model-opt-name">{modelId}</span>
                                                </div>
                                                <div className="model-opt-sub">
                                                  {connection.automatic ? "由模型服务提供" : connection.name}
                                                </div>
                                              </div>
                                              <div className="model-opt-right">{active && <span className="model-check">✓</span>}</div>
                                            </button>
                                          );
                                        })}
                                      </div>
                                    ))}
                                  </section>
                                )}
                                {browsingExternalModels.length > 0 && (
                                  <section
                                    className="model-source-section"
                                    data-model-source="native"
                                    aria-label={`${browsingHarnessMeta.name} 原生模型`}
                                  >
                                    <div className="model-source-head">
                                      <span className="model-source-title">{browsingHarnessMeta.name} 原生模型</span>
                                      <span className="model-source-hint">由 Agent 配置提供</span>
                                    </div>
                                    <div className="model-group">
                                      {browsingExternalModels.map((opt) => {
                                        const active = activeHarness === browsingHarnessId &&
                                          selectedHarnessModelSource === "native" &&
                                          selectedHarnessModelId === opt.id;
                                        return (
                                          <button
                                            key={opt.id}
                                            type="button"
                                            disabled={browsingHarnessId !== activeHarness && (isStreaming || switchingHarness)}
                                            className={`composer-model-opt ${active ? "active" : ""}`}
                                            onClick={() => {
                                              const targetId = browsingHarnessId;
                                              selectEngineAndModel({
                                                targetHarnessId: targetId,
                                                modelId: opt.id,
                                                options: { modelSource: "native" },
                                                applyLocalModel: () => setSelectedHarnessModelId(targetId, opt.id, "", "native")
                                              });
                                            }}
                                          >
                                            <div className="model-opt-left">
                                              <div className="model-opt-title">
                                                {opt.isDefault && <span className="routing-badge">默认</span>}
                                                <span className="model-opt-name">{opt.label || opt.id}</span>
                                              </div>
                                              {opt.label && opt.label !== opt.id && (
                                                <div className="model-opt-sub">{opt.id}</div>
                                              )}
                                            </div>
                                            <div className="model-opt-right">
                                              {typeof opt.contextWindow === "number" && opt.contextWindow > 0 && (
                                                <span className="model-ctx-tag">
                                                  {formatContextWindowTag(opt.contextWindow)}
                                                </span>
                                              )}
                                              {active && <span className="model-check">✓</span>}
                                            </div>
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </section>
                                )}
                              </div>
                            )}
                          </>
                        ) : modelOptions.length === 0 ? (
                          <div className="model-popover-empty">
                            <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)" }}>
                              {showMagpie ? "尚未配置可用模型或 Magpie 本地路由。" : "尚未配置可用模型。"}
                            </div>
                            <button
                              type="button"
                              className="btn btn-accent"
                              style={{ padding: "5px 10px", fontSize: "var(--ui-font-sm)" }}
                              onClick={() => {
                                setModelPopoverOpen(false);
                                openSettings("models");
                              }}
                            >
                              前往设置 → 模型服务
                            </button>
                          </div>
                        ) : groupedModelOptions.length === 0 ? (
                          <div className="model-popover-empty">
                            <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-muted)" }}>
                              未匹配到相关模型，请尝试其他关键词。
                            </div>
                          </div>
                        ) : (
                          <div className="model-popover-list">
                            {groupedModelOptions.map((grp) => (
                              <div key={grp.providerId} className="model-group">
                                <div className="model-group-label">{grp.providerName}</div>
                                {grp.items.map((opt) => {
                                  const active = activeHarness === "creaone-native" && selectedModelMeta?.key === opt.key;
                                  const sourceBadge = formatContextWindowBadge(
                                    opt.contextResolution.source
                                  );
                                  return (
                                    <button
                                      key={opt.key}
                                      type="button"
                                      disabled={activeHarness !== "creaone-native" && (isStreaming || switchingHarness)}
                                      className={`composer-model-opt ${active ? "active" : ""}`}
                                      title={formatContextWindowTooltip(opt.contextResolution, {
                                        offlineEstimated: opt.offlineEstimated
                                      })}
                                      onClick={() => {
                                        selectEngineAndModel({
                                          targetHarnessId: "creaone-native",
                                          modelId: opt.modelId,
                                          options: { providerId: opt.providerId, nativeModelKey: opt.key },
                                          applyLocalModel: () => setSelectedModelKey(opt.key)
                                        });
                                      }}
                                    >
                                      <div className="model-opt-left">
                                        <div className="model-opt-title">
                                          {opt.isRoutingGroup && (
                                            <span className="routing-badge">路由组</span>
                                          )}
                                          <span className="model-opt-name">{opt.displayName}</span>
                                        </div>
                                        {opt.displayName !== opt.modelId && (
                                          <div className="model-opt-sub">{opt.modelId}</div>
                                        )}
                                      </div>
                                      <div className="model-opt-right">
                                        {opt.contextResolution.conflict && (
                                          <span
                                            className="model-conflict-badge"
                                            title={`发现值 ${formatContextWindowTag(opt.contextResolution.conflict.tokens)} 与规格不一致`}
                                          >
                                            ⚠
                                          </span>
                                        )}
                                        {sourceBadge && (
                                          <span className={`model-source-badge ${sourceBadge.tone}`}>
                                            {sourceBadge.text}
                                          </span>
                                        )}
                                        <span className="model-ctx-tag">{opt.contextWindowTag}</span>
                                        {active && <span className="model-check">✓</span>}
                                      </div>
                                    </button>
                                  );
                                })}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="model-popover-foot dual-em-foot">
                      <span className={`dual-em-foot-note ${browsingHarnessId !== activeHarness ? "handoff" : ""}`}>
                        {browsingHarnessId !== activeHarness
                          ? (() => {
                              const mode = sessionHandoffMap.get(browsingHarnessId) ?? "none";
                              const h = resolveHandoffModeLabel(mode);
                              return `⇄ 切换将${h.label}`;
                            })()
                          : "仅对当前会话生效"}
                      </span>
                      <button
                        type="button"
                        className="model-manage-link"
                        onClick={() => {
                          setModelPopoverOpen(false);
                          openSettings(browsingHarnessId === "creaone-native" ? "models" : "harnesses");
                        }}
                      >
                        ⚙ 管理引擎与模型 ›
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 触点 2.5：Computer Use 单行紧凑状态标签（复用工具栏恒定高度，点击展开不占空间的 Portal 详情浮层） */}
              {desktopPillModel.visible && (
                <div
                  className={`desktop-grant-bar tone-${desktopPillModel.tone}${desktopPopoverOpen ? " open" : ""}`}
                  role="status"
                  aria-live="polite"
                  ref={desktopPillWrapRef}
                >
                  <button
                    type="button"
                    className="desktop-grant-trigger"
                    aria-haspopup="dialog"
                    aria-expanded={desktopPopoverOpen}
                    aria-label={`电脑操作状态：${desktopPillModel.badge}，${desktopPillModel.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPlusPopoverOpen(false);
                      setModelPopoverOpen(false);
                      setPermPopoverOpen(false);
                      setPendingFullConfirm(false);
                      setDesktopPopoverOpen((v) => !v);
                    }}
                  >
                    <span className={`desktop-grant-dot tone-${desktopPillModel.tone}`} aria-hidden="true" />
                    <MonitorSmartphone size={13} aria-hidden="true" />
                    <span className="desktop-grant-target">{desktopPillModel.label}</span>
                    <span className="desktop-grant-badge">{desktopPillModel.badge}</span>
                  </button>
                  {desktopPillModel.running && (
                    <button
                      type="button"
                      className="desktop-grant-stop"
                      aria-label="停止电脑操作"
                      disabled={resolvingDesktopHandoff}
                      onClick={(e) => {
                        e.stopPropagation();
                        void stopDesktopSession();
                      }}
                    >
                      停止
                    </button>
                  )}
                </div>
              )}
              </div>
            </div>

            {/* 右侧操作组：聚合运行策略浮层 + 发送/停止按钮 */}
            <div className="composer-actions">
              {/* 触点 3：聚合「运行策略」浮层（场景 / 权限 / 自主协同） */}
              <div className="composer-perm-wrap" ref={permPopoverWrapRef}>
                <button
                  type="button"
                  className={`composer-perm-trigger mode-${readOnlyBot ? "standard" : activePermissionMode} ${permPopoverOpen ? "open" : ""}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPlusPopoverOpen(false);
                    setModelPopoverOpen(false);
                    setPendingFullConfirm(false);
                    setPermPopoverOpen((v) => !v);
                  }}
                  title={readOnlyBot ? "Bot 只读保护" : `场景：${activeSceneMeta.label} · 权限：${activePermMeta.label} · 协同：${collabMeta.label}\n${activePermMeta.guardrailSummary}`}
                >
                  {!readOnlyBot && activePermissionMode === "full" ? <ShieldAlert size={14} /> : <ShieldCheck size={14} />}
                  <span className="perm-trigger-name">{readOnlyBot ? "只读保护" : activePermMeta.shortLabel}</span>
                  <ChevronDown className="model-trigger-caret" size={12} />
                </button>

                {permPopoverOpen && (
                  <div
                    className="composer-perm-popover policy-hub"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setPermPopoverOpen(false);
                        setPendingFullConfirm(false);
                        textareaRef.current?.focus();
                      }
                    }}
                  >
                    {pendingFullConfirm && !readOnlyBot ? (
                      <div className="perm-confirm-box">
                        <div className="perm-confirm-title">⚡ 确认开启「完整访问」权限？</div>
                        <div className="perm-confirm-desc">
                          开启后仅对当前会话生效。除下方<strong>绝对红线</strong>外，工具与命令将直接执行，
                          不再逐次弹出审批，包括跨目录文件访问、依赖缓存、临时目录、复合命令、构建测试、网络、Git 与已启用 MCP（当前为本机非沙箱执行环境）：
                        </div>
                        <ul className="perm-confirm-list">
                          <li>
                            <strong>绝对红线（直接拒绝）：</strong>
                            {HARD_DENY_GUARDRAILS[0]}；{HARD_DENY_GUARDRAILS[1]}
                          </li>
                        </ul>
                        <div className="perm-confirm-actions">
                          <button
                            type="button"
                            className="btn btn-accent"
                            onClick={() => {
                              setPendingFullConfirm(false);
                              setPermPopoverOpen(false);
                              void switchPermissionMode("full");
                              textareaRef.current?.focus();
                            }}
                          >
                            确认开启完整访问
                          </button>
                          <button
                            type="button"
                            className="btn btn-subtle"
                            onClick={() => setPendingFullConfirm(false)}
                          >
                            暂不开启
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="policy-hub-body">
                        <div className="policy-hub-section">
                          <div className="policy-hub-label">
                            <span>工作场景</span>
                            <button
                              type="button"
                              className="policy-hub-mini-link"
                              onClick={() => {
                                setPermPopoverOpen(false);
                                openSettings("scenes");
                              }}
                            >
                              + 自定义
                            </button>
                          </div>
                          <div className="policy-hub-grid">
                            {scenes.map((sc) => {
                              const isCur = sc.id === activeSceneMeta.id;
                              return (
                                <button
                                  key={sc.id}
                                  type="button"
                                  className={`policy-hub-opt ${isCur ? "active" : ""}`}
                                  title={sc.description || sc.label}
                                  onClick={() => {
                                    void switchScene(sc.id);
                                  }}
                                >
                                  {sc.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <div className="policy-hub-section">
                          <div className="policy-hub-label">
                            <span>权限审批</span>
                            <span className="policy-hub-safe-note">硬护栏始终生效</span>
                          </div>
                          <div className="policy-hub-stack">
                            {readOnlyBot ? <span>Bot 只读保护</span> : PERMISSION_MODE_OPTIONS.map((opt) => {
                              const isCur = opt.id === activePermissionMode;
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  title={opt.description}
                                  className={`policy-hub-opt ${isCur ? (opt.id === "full" ? "warn-active" : "active") : ""}`}
                                  onClick={() => {
                                    if (opt.id === "full" && activePermissionMode !== "full") {
                                      setPendingFullConfirm(true);
                                      return;
                                    }
                                    if (!isCur) {
                                      void switchPermissionMode(opt.id);
                                    }
                                  }}
                                >
                                  {opt.shortLabel}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {activeHarness === "codex" && activeSession && (
                          <div className="policy-hub-section">
                            <div className="policy-hub-label">
                              <span>Codex 连接</span>
                              <span className="policy-hub-safe-note">仅影响资源回收</span>
                            </div>
                            <label className="policy-hub-toggle">
                              <input
                                type="checkbox"
                                checked={activeSession.agentKeepAlive === true}
                                disabled={savingAgentKeepAlive}
                                onChange={(event) => void setAgentKeepAlive(event.currentTarget.checked)}
                              />
                              <span>保持当前会话连接常驻</span>
                            </label>
                            <p className="policy-hub-note">
                              当前默认不自动回收闲置连接；开启后持久化为常驻偏好，即使部署方显式启用回收策略也会保留。发送下一条消息只续接原线程，不猜测会话、不扩大权限。
                            </p>
                          </div>
                        )}

                        <div className="policy-hub-section">
                          <div className="policy-hub-label">
                            <span>自主协同</span>
                            <button
                              type="button"
                              className="policy-hub-mini-link"
                              onClick={() => {
                                setPermPopoverOpen(false);
                                openSettings("orchestration");
                              }}
                            >
                              配置引擎池 ›
                            </button>
                          </div>
                          <div className="policy-hub-stack" role="listbox" aria-label="自主协同模式">
                            {COLLABORATION_MODE_OPTIONS.map((opt) => {
                              const isCur = opt.id === collaborationMode;
                              return (
                                <button
                                  key={opt.id}
                                  type="button"
                                  role="option"
                                  aria-selected={isCur}
                                  disabled={collabDisabled}
                                  data-testid={`collab-option-${opt.id}`}
                                  title={opt.description}
                                  className={`policy-hub-opt ${isCur ? "active" : ""}`}
                                  onClick={() => {
                                    if (isCur) return;
                                    setCollabChoice(opt.id);
                                    if (activeDraftSessionId) {
                                      rememberCollaborationMode(localStorage, activeDraftSessionId, opt.id);
                                    }
                                  }}
                                >
                                  {opt.shortLabel}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="model-popover-foot">
                      <button
                        type="button"
                        className="model-manage-link"
                        onClick={() => {
                          setPermPopoverOpen(false);
                          setPendingFullConfirm(false);
                          openSettings("preferences");
                        }}
                      >
                        设置默认权限与查看护栏
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 触点 4（辅助）：提示词润色图标按钮（30×30px 幽灵态，0px 高度变化） */}
              <div className="polish-wrap" ref={polish.wrapRef}>
                <button
                  type="button"
                  className="polish-btn"
                  data-mode={polish.mode}
                  aria-busy={polish.mode === "busy"}
                  aria-label={polish.buttonLabel}
                  title={polish.buttonLabel}
                  disabled={polish.buttonDisabled}
                  onClick={() => void polish.startPolish()}
                >
                  <span>
                    {polish.mode === "busy" ? (
                      <>
                        <svg className="icon-trio polish-trio" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
                          <path className="star-a" d="M11.6 3.5c.35 3.1 1.75 4.5 4.85 4.85-3.1.35-4.5 1.75-4.85 4.85-.35-3.1-1.75-4.5-4.85-4.85 3.1-.35 4.5-1.75 4.85-4.85Z" />
                          <path className="star-b" d="M18.5 12.6c.22 1.9 1.08 2.76 2.98 2.98-1.9.22-2.76 1.08-2.98 2.98-.22-1.9-1.08-2.76-2.98-2.98 1.9-.22 2.76-1.08 2.98-2.98Z" />
                          <path className="star-c" d="M6.4 14.5c.18 1.5.85 2.18 2.35 2.35-1.5.18-2.18.85-2.35 2.35-.18-1.5-.85-2.18-2.35-2.35 1.5-.18 2.18-.85 2.35-2.35Z" />
                        </svg>
                        <svg className="icon-cancel" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
                          <path d="M18 6 6 18" />
                          <path d="m6 6 12 12" />
                        </svg>
                      </>
                    ) : polish.mode === "undo" ? (
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M4 8.5v4.5h4.5" />
                        <path d="M4.6 12.6A7.6 7.6 0 1 1 7.2 18" />
                        <path fill="currentColor" stroke="none" d="M12.2 9.4c.12 1 .56 1.44 1.56 1.56-1 .12-1.44.56-1.56 1.56-.12-1-.56-1.44-1.56-1.56 1-.12 1.44-.56 1.56-1.56Z" />
                      </svg>
                    ) : polish.mode === "same" ? (
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="12" cy="12" r="8.8" strokeOpacity="0.28" />
                        <path className="polish-check-path" d="m8.2 12.2 2.6 2.6 5.1-5.2" />
                      </svg>
                    ) : polish.mode === "error" ? (
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="12" cy="12" r="9.2" />
                        <line x1="12" x2="12" y1="8" y2="12.2" />
                        <circle cx="12" cy="15.8" r="0.6" fill="currentColor" />
                      </svg>
                    ) : (
                      <svg className="polish-wand" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <g className="wand-body">
                          <path d="m14.8 9.2-9.2 9.2a1.75 1.75 0 0 0 2.48 2.48l9.2-9.2Z" />
                          <path d="M12.3 11.7 14.8 14.2" />
                        </g>
                        <path className="wand-star-main" fill="currentColor" stroke="none" d="M18.2 1.8c.2 1.9 1.1 2.8 3 3-1.9.2-2.8 1.1-3 3-.2-1.9-1.1-2.8-3-3 1.9-.2 2.8-1.1 3-3Z" />
                        <path className="wand-star-sub" fill="currentColor" stroke="none" d="M6.8 3.2c.15 1.2.7 1.75 1.9 1.9-1.2.15-1.75.7-1.9 1.9-.15-1.2-.7-1.75-1.9-1.9 1.2-.15 1.75-.7 1.9-1.9Z" />
                      </svg>
                    )}
                  </span>
                </button>
              </div>

              {isStreaming && (
                <div className="composer-more" ref={moreMenuWrapRef}>
                  <button
                    type="button"
                    className="more-btn"
                    aria-label="更多发送方式"
                    aria-haspopup="menu"
                    aria-expanded={moreMenuOpen}
                    title="更多发送方式"
                    disabled={isStopping || stoppingAndSending}
                    onClick={() => setMoreMenuOpen((v) => !v)}
                  >
                    <MoreVertical size={15} />
                  </button>
                  {moreMenuOpen && (
                    <div
                      className="composer-more-menu"
                      role="menu"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          setMoreMenuOpen(false);
                          textareaRef.current?.focus();
                        }
                      }}
                    >
                      <button
                        type="button"
                        role="menuitem"
                        disabled={!stopAndSendGate.allowed || stoppingAndSending}
                        title={stopAndSendHint}
                        onClick={() => void handleStopAndSend()}
                      >
                        停止当前轮并发送
                        <small>{stopAndSendHint}</small>
                      </button>
                    </div>
                  )}
                </div>
              )}
              {isStreaming && (
                <button type="button" className="stop-btn" aria-label={isStopping ? "正在停止" : "停止"} title="停止当前轮" disabled={isStopping} onClick={() => void abortGeneration()}>
                  {isStopping
                    ? <LoaderCircle className="spin" size={13} />
                    : <Square size={12} fill="currentColor" />}
                </button>
              )}
              {isStreaming && !isStopping && steeringSupported && !hasActiveWorkflow && (
                <button
                  type="button"
                  className="guide-btn"
                  aria-label="引导本轮"
                  title={
                    activeHarness === "creaone-native"
                      ? `在下一个安全工具节点注入当前轮；未进入工具步骤时会等待本轮结束${guideShortcutSuffix}`
                      : activeHarness === "pi"
                        ? `Pi 先受理排队，本轮下个步骤送达后才显示在对话里${guideShortcutSuffix}`
                        : `立即向当前轮次插入引导${guideShortcutSuffix}`
                  }
                  disabled={!canGuide || composerBudget.sendBlocked}
                  onClick={() => void handleGuide()}
                >
                  <CornerDownRight size={14} />
                  {guiding ? "引导中…" : "引导本轮"}
                </button>
              )}
              {(!isStreaming || shouldQueue) && (
                <button
                  type="button"
                  className="send-btn"
                  aria-label={shouldQueue ? "加入队列" : preservePausedQueue ? "仅发送这条，不恢复队列" : orchestrateBarOpen ? "发起编排" : "发送"}
                  title={shouldQueue ? "加入队列 (Enter)" : preservePausedQueue ? "仅发送这条，原暂停队列保持不变 (Enter)" : orchestrateBarOpen ? "发起编排" : "发送 (Enter)"}
                  disabled={
                    runtimeStatus !== "online" ||
                    sessionInteractionBlocked ||
                    composerDraftOnly ||
                    composerBudget.sendBlocked ||
                    sending ||
                    orchestrating ||
                    hasUploadingAttachments ||
                    (orchestrateBarOpen
                      ? orchestrateMode !== "review_only" && !inputText.trim()
                      : !hasComposerContent)
                  }
                  onClick={handleSubmit}
                >
                  {orchestrating
                    ? "启动中…"
                    : hasUploadingAttachments
                      ? "上传中…"
                      : sending
                        ? "发送中…"
                        : shouldQueue ? <><ListPlus size={16} />{messageQueue?.items.length || messageQueue?.paused ? "加入队列" : "下一轮排队"}</>
                        : preservePausedQueue ? "仅发送这条"
                        : orchestrateBarOpen
                          ? "发起编排"
                          : <ArrowUp size={19} strokeWidth={2.4} />}
                </button>
              )}
            </div>
          </div>
        </div>

        {welcome && (
          <div className="task-starters" aria-label="任务示例">
            {runtimeStatus === "online" && !needsModel && !hasComposerContent && !selectedSkill && starters.map(({ scene, icon: Icon, title, text }) => (
              <button key={scene} title={text} onClick={() => {
                if (scene !== activeScene) void switchScene(scene);
                handleInputChange(text);
                textareaRef.current?.focus();
              }}>
                <Icon size={16} />{title}
              </button>
            ))}
          </div>
        )}
        {!empty && !loadingSessionData && (
          <div className="telemetry-bar">
            <div className="telemetry-group">
              <SessionStatsReadout
                sessionId={activeSession?.id ?? null}
                isStreaming={isStreaming}
                isStopping={isStopping}
                fallbackStats={sessionStats}
                harness={activeHarness}
              />
              {!sourceTask && <MessageFinder feed={chatFeed} key={activeSession?.id} entries={chatEntries}
                shortcutLabel={shortcutDisplayText(appShortcuts.findMessages, osStyle)}
                loading={history.loading} hasEarlier={history.before !== null} onEarlier={requestEarlier} onSelect={setJumpId} />}
            </div>

            <button
              type="button"
              className={`telemetry-context-btn ${
                isContextCritical ? "danger" : isContextHigh ? "warn" : ""
              }`}
              disabled={compactingSession || contextOrganizing || runtimeStatus !== "online"}
              aria-haspopup="dialog"
              aria-busy={contextOrganizing}
              data-testid="context-usage"
              onClick={() => setCompactConfirmOpen(true)}
              title={telemetryDetailTooltip + "\n点击确认后压缩历史（也可使用 /compact）"}
            >
              <span className="telemetry-ctx-bar" aria-hidden="true">
                <i
                  className={isContextCritical ? "danger" : isContextHigh ? "warn" : ""}
                  style={{ width: `${Math.max(contextTokens ? 3 : 0, Math.min(100, hasValidContextWindow ? Math.round((contextTokens / safeContextWindow) * 100) : 0))}%` }}
                />
              </span>
              <span>
                {contextOrganizing
                  ? contextStatusLabel(contextStatus)
                  : compactingSession
                  ? "压缩中…"
                  : contextTokens ? <>
                    上下文 <span className={hasValidContextWindow && !isContextHigh ? "context-amount" : undefined}>
                      {contextEstimated ? "≈" : ""}{formatCompactTokens(contextTokens)}
                      {hasValidContextWindow && ` / ${formatContextWindowTag(safeContextWindow)} · `}
                    </span>{hasValidContextWindow && percentLabel}
                  </>
                    : "上下文 —"}
              </span>
              {!compactingSession && !contextOrganizing && isContextHigh && (
                <span className="telemetry-compact-hint">压缩</span>
              )}
            </button>
            {contextStatus && !contextOrganizing && (
              <span
                className={`telemetry-context-status tone-${contextStatusTone(contextStatus)}`}
                title={contextStatusLines(contextStatus, activeHarness).join("\n")}
                data-testid="context-status"
              >
                {contextStatus.state === "completed" ? "✓" : "✕"} {contextStatusLabel(contextStatus)}
              </span>
            )}
          </div>
        )}
      </div>

      {lightboxState && (
        <AttachmentLightbox
          images={lightboxState.images}
          initialIndex={lightboxState.initialIndex}
          onClose={() => setLightboxState(null)}
        />
      )}

      {compactConfirmOpen && (
        <ConfirmDialog
          title="压缩当前会话上下文？"
          description="将归档早期消息并生成摘要，压缩后原始历史不再进入上下文，当前会话仍可继续。"
          detail={
            contextTokens
              ? `当前上下文占用：${contextEstimated ? "≈" : ""}${formatCompactTokens(contextTokens)}${
                  hasValidContextWindow ? ` / ${formatContextWindowTag(safeContextWindow)}（${percentLabel}）` : ""
                }`
              : "当前上下文占用：—"
          }
          confirmLabel={compactingSession ? "压缩中…" : "确认压缩"}
          busy={compactingSession}
          onCancel={() => setCompactConfirmOpen(false)}
          onConfirm={() => {
            setCompactConfirmOpen(false);
            void compactCurrentSession();
          }}
        />
      )}

      {docViewer && (
        <div className="doc-viewer-overlay" onClick={() => setDocViewer(null)}>
          <aside
            className="doc-viewer-panel"
            role="dialog"
            aria-label={docViewer.title}
            style={{ width: docViewerWidth }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="doc-viewer-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整文档侧边栏宽度"
              title="拖动调整宽度（双击恢复默认）"
              onPointerDown={handleDocViewerResizeStart}
              onDoubleClick={() => {
                setDocViewerWidth(760);
                try { localStorage.setItem("creaone.docViewer.width", "760"); } catch { /* 忽略存储写入失败 */ }
              }}
            />
            <div className="doc-viewer-head">
              <span className="doc-viewer-title" title={docViewer.title}>📄 {docViewer.title}</span>
              <button type="button" className="doc-viewer-close" onClick={() => setDocViewer(null)}>
                ✕ 关闭
              </button>
            </div>
            <div className="doc-viewer-body">
              <MarkdownRenderer content={docViewer.content} onLinkError={handleLinkError} />
            </div>
          </aside>
        </div>
      )}
      {desktopPopoverOpen && desktopPillModel.visible && typeof document !== "undefined" && createPortal(
        <div
          ref={desktopPopoverRef}
          className="desktop-status-popover"
          role="dialog"
          aria-label="电脑操作状态与授权详情"
          style={{
            left: `${desktopPopoverPos.left}px`,
            top: `${desktopPopoverPos.top}px`,
            maxHeight: `${desktopPopoverPos.maxHeight}px`,
            visibility: desktopPopoverPos.hidden ? "hidden" : "visible",
          }}
        >
          {desktopState?.handoffRequired && (
            <div className="desktop-popover-section is-warn">
              <div className="desktop-popover-head">
                <strong>电脑操作需要人工接管</strong>
                <span className="desktop-grant-badge">需接管</span>
              </div>
              <div className="desktop-popover-desc">
                {desktopState.handoffReason || "请手动完成登录或验证操作后交还给 Agent。"}
              </div>
              <div className="desktop-permission-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={resolvingDesktopHandoff}
                  onClick={() => {
                    setDesktopPopoverOpen(false);
                    void resolveDesktopHandoff("resume");
                  }}
                >
                  已完成，交还给 Agent
                </button>
                <button
                  type="button"
                  className="btn btn-subtle btn-sm"
                  disabled={resolvingDesktopHandoff}
                  onClick={() => {
                    setDesktopPopoverOpen(false);
                    void resolveDesktopHandoff("cancel");
                  }}
                >
                  取消接管
                </button>
              </div>
            </div>
          )}
          {(missingDesktopPermission || readyPermissionKey) && !desktopState?.handoffRequired && (() => {
            const isReady = !missingDesktopPermission && Boolean(readyPermissionKey);
            const meta = desktopPermissionMeta(missingDesktopPermission ?? readyPermissionKey!);
            const isMacDesktop = desktopState?.platform === "darwin";
            return (
              <div className={`desktop-permission-banner${isReady ? " is-ready" : ""}`} role={isReady ? "status" : "alert"} aria-live="polite">
                <div className="desktop-permission-head">
                  <strong>
                    {isReady
                      ? `系统「${meta.label}」权限已就绪`
                      : `需要系统「${meta.label}」权限`}
                  </strong>
                  {isReady && (
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      onClick={() => {
                        setReadyPermissionKey(null);
                        setDesktopPopoverOpen(false);
                      }}
                    >
                      关闭
                    </button>
                  )}
                </div>
                <div>
                  {isReady
                    ? "可以继续刚才的任务；真实操作仍会在对话中请你确认应用、窗口与范围。"
                    : `${meta.purpose}。注意：授予系统权限不代表所有应用均已获准操作，后续仍须在对话中确认具体窗口。`}
                </div>
                {!isReady && isMacDesktop && (() => {
                  const hint = macOsUpgradePermissionHint(desktopState?.platform, desktopState?.permissions);
                  return hint ? <div className="computer-use-setup-note">{hint}</div> : null;
                })()}
                <div className="desktop-permission-actions">
                  {isReady ? (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={isStreaming}
                      onClick={() => {
                        setReadyPermissionKey(null);
                        setDesktopPopoverOpen(false);
                        void continueAfterDesktopPermission();
                      }}
                    >
                      继续当前任务
                    </button>
                  ) : (
                    <>
                      {isMacDesktop && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void handleOpenDesktopPermissionSettings(meta.key)}
                        >
                          前往授权
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-subtle btn-sm"
                        disabled={permissionChecking}
                        onClick={() => void handleRecheckDesktopPermission(isMacDesktop)}
                      >
                        {permissionChecking ? "正在检测…" : "重新检测权限"}
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })()}
          {desktopState?.binding && (() => {
            const summary = formatDesktopGrantSummary(desktopState.binding);
            const running = desktopState.actionPhase === "observing" || desktopState.actionPhase === "reading" || desktopState.actionPhase === "dispatching";
            return (
              <div className="desktop-popover-section">
                <div className="desktop-popover-head">
                  <strong>{summary.targetKindLabel}已授权</strong>
                  <span className="desktop-grant-badge">{desktopPillModel.badge}</span>
                </div>
                <div className="desktop-popover-target">{summary.target}</div>
                {summary.taskSummary && (
                  <div className="desktop-popover-meta">任务：{summary.taskSummary}</div>
                )}
                <div className="desktop-popover-meta">{summary.scope} · {summary.grantPolicyLabel} · {summary.expiry}</div>
                {!readOnlyBot && activePermissionMode === "full" && desktopState.binding.actionGrant === "strict" && (
                  <div className="desktop-popover-meta">
                    提示：当前绑定沿用切换完整访问前的逐项确认策略；撤销后重新授权可生效一次确认任务范围。
                  </div>
                )}
                <div className="desktop-permission-actions">
                  {running && (
                    <button
                      type="button"
                      className="btn btn-subtle btn-sm"
                      disabled={resolvingDesktopHandoff}
                      onClick={() => void stopDesktopSession()}
                    >
                      停止
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-subtle btn-sm"
                    disabled={resolvingDesktopHandoff}
                    onClick={() => {
                      setDesktopPopoverOpen(false);
                      void revokeDesktopGrant();
                    }}
                  >
                    撤销授权
                  </button>
                </div>
              </div>
            );
          })()}
        </div>,
        document.body,
      )}
    </main>
    </TaskContext.Provider>
  );
};
