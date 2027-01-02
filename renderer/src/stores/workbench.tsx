import { useAppearance } from "./useAppearance";
import { createChatFeed } from "./chatFeed";
import { createTaskProgress } from "./taskProgress";
import { activityPoint } from "../utils/turnActivity";
import { isSameDesktopPublicState } from "../utils/desktopStatusPill";
import { UsageActionsContext, UsageContext, useUsageFeed } from "./usage";
import { clearLocalStreamRate, getSessionTelemetry, markSessionTurnWaiting, setLocalStreamRate, setSessionTelemetry } from "./streamRate";
import { tokenWeight } from "../../../common/token-estimate.ts";
import { chooseOption, confirmAction } from "../utils/appDialog";
import type { GuidanceResult, Input, MessageQueue, SavedReview, TurnInputSnapshot } from "../types/contract";
import type { CodeLocation } from "../utils/codeQuote";
import {
  resolveAppShortcuts,
  validateAppShortcutConfig,
  type AppShortcutConfig
} from "../../../common/shortcuts.ts";
import {
  nextDeliverableSelection,
  type DeliverableSelection,
} from "../utils/deliverableState";
import {
  mergeConfirmedWorkspaceOrder,
  workspaceRollbackOrder
} from "../utils/workspaceReorder";
import { sanitizeOutgoingEngineFields } from "../utils/assistantRouting";
import { clearTurnCostFromStats, setGlobalCostDisplayContext } from "../utils/costFormat";
import { clearSessionPanelState } from "../utils/sessionWorkspaceState";
/**
 * CreaOne 工作台全局状态管理（React Context + Actions）
 * 负责协调本地 Runtime 连接、工作空间/会话切换、SSE 实时流归并、审批交互、快照回滚与设置同步
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import {
  ApiError,
  apiClient,
  resolveRuntimeConfig,
  saveDevRuntimeConfig
} from "../api/client";
import {
  BUILTIN_SCENES,
  DEFAULT_AGENT_CONFIG,
  createEmptySessionStats,
  resolveSceneMeta,
  type AcpHarnessPreset,
  type ActBrowserInput,
  type ActivateWorkflowGraphResult,
  type AgentRuntimeConfig,
  type AgentTaskRecord,
  type ApprovalDecision,
  type ApproveWorkflowInput,
  type BrowserMode,
  type BrowserSessionState,
  type DesktopPublicState,
  type ChatAttachment,
  type ChatEntry,
  type CollaborationMode,
  type ContextWindowResolution,
  type CreateAcpHarnessInput,
  type CreateMemoryInput,
  type CreateSceneInput,
  type CreateWorkflowGraphInput,
  type CreateWorkspaceInput,
  type DesktopConfig,
  type DiscoverModelsInput,
  type DiscoverModelsResult,
  type DraftAttachment,
  type ExportArtifactResult,
  type ExportExcelInput,
  type ExportWordInput,
  type ExportWorkflowResult,
  type ExternalSessionImportResult,
  type ExternalSessionRef,
  type ExplicitReasoningLevel,
  type ExtensionPlugin,
  type ExtensionSkill,
  type FileConflictConfirmation,
  type FileSnapshot,
  type GitCheckpoint,
  type HarnessId,
  type HarnessInfo,
  type HarnessUpgradeInfo,
  type HarnessInstallResponse,
  type HealthData,
  type MagpieStatusData,
  type McpServer,
  type MemoryItem,
  type MemoryPatch,
  type ModelContextWindowItem,
  type ModelProvider,
  type OrchestrationPreflightInput,
  type OrchestrationPreflightResult,
  type OrchestrationPreset,
  type OrchestrationProfile,
  type OrchestrationProfilePatch,
  type PendingApprovalRecord,
  type PublicAgentModelConnection,
  type PermissionMode,
  type ReasoningLevel,
  type ReviewItemLevel,
  type RightTabType,
  type RuntimeConfig,
  type ScanSkillsResult,
  type SceneConfig,
  type SceneType,
  type Session,
  type SessionEventRecord,
  type SessionGroupMode,
  type SessionStats,
  type SettingsTabType,
  type StartWorkflowInput,
  type SyncMagpieInput,
  type SyncTeamBundleInput,
  type TablePreviewPayload,
  type TeamBundleConfig,
  type TeamBundleSyncResult,
  type TestMcpServerResult,
  type ToastMessage,
  type MacUpdateRollbackResult,
  type UpdateCheckResult,
  type UpdateTaskState,
  type UpdateConfig,
  type UpdateConfigPatch,
  type UpdateHarnessConfigInput,
  type UpdateSceneInput,
  type UpdateWorkflowGraphInput,
  type UpsertMcpServerInput,
  type UpsertModelProviderInput,
  type UpsertSkillInput,
  type WorkflowGraphRecord,
  type WorkflowGraphsState,
  type WorkflowRun,
  type WorkflowRetryStageInput,
  type Workspace
} from "../types/contract";
import {
  normalizeBrowserUrl,
  mergeBrowserStateOnHandoffRequired,
  mergeBrowserStateOnHandoffResolved,
  createOneTimeLoader,
  observeUpdateTask,
  updateTaskView,
  normalizeUpdateFeedPatch
} from "../utils/browserUpdate";
import { mergeDiffTimeline } from "../utils/diffTimeline";
import { deriveDeliveryCardState } from "../utils/deliveryCard";
import {
  fileConflictPreviewData,
  rollbackPreviewFromSkipped,
  type ConflictOperationResult
} from "../utils/fileConflictPreview";
import {
  normalizeDefaultPermissionMode,
  normalizePermissionMode,
  resolveNewSessionPermissionMode,
  resolvePermissionModeMeta
} from "../utils/permissions";
import { refreshSkillsAfterScan } from "../utils/skills";
import { formatSkillUnavailableMessage } from "../utils/skillFeedback";
import { mergeLoadedSkills } from "../utils/turnCapabilities";
import {
  consumeSkillDraft,
  dropSkillDrafts,
  moveSkillDraft,
  removeSkillFromDrafts,
  setSkillDraft,
  skillDraftFor,
  type SkillDraftMap
} from "../utils/skillDraft";
import {
  extractDiscoveredContextMap,
  resolveContextWindow,
  withReportedModelContextWindow,
  type DiscoveredContextCacheEntryV2
} from "../utils/modelContext";
import {
  COMPOSER_ATTACHMENTS_STORAGE_KEY,
  COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY,
  COMPOSER_TEXT_STORAGE_KEY,
  NEW_SESSION_DRAFT_KEY,
  createAttachmentCheckTracker,
  draftKeyForSession,
  draftsToCheckableAttachmentInputs,
  partitionRestoredAttachments,
  reconcileCheckedAttachments,
  selectRetainedDraftKeys,
  type AttachmentDraftMap,
  type ComposerReplyQuote
} from "../utils/composerDraft";
import { clearTraySnapshot, patchTraySnapshot, readTraySnapshot } from "../utils/traySnapshot";
import { composerTextStore } from "./composerDrafts";
import {
  DEFAULT_ATTACHMENT_PROMPT,
  MAX_ATTACHMENTS_PER_MESSAGE,
  createLocalAttachmentId,
  draftsToAttachmentInputs,
  fileToBase64,
  inferAttachmentName,
  isServerAttachmentId,
  isSupportedImage,
  normalizeImageFile,
  resolveWorkspaceRelative,
  revokeAttachmentPreviewUrl,
  revokeAttachmentPreviewUrls,
  validateAttachmentSize
} from "../utils/attachments";
import {
  applyHarnessHandoffResult,
  DEFAULT_ACP_PRESETS,
  DEFAULT_HARNESS_LIST,
  extractTurnHarnessMap,
  harnessResumeFallbackEntry,
  mergeHarnessHandoffEntries,
  normalizeDefaultHarnessId,
  normalizeEventAttachments,
  normalizeHarnessId,
  projectEventsToChatEntries,
  resolveDefaultHarnessId,
  resolveHarnessDisplayMeta,
  resolveHarnessEffectiveModel,
  resolveSelectedHarnessModel,
  resolveSubagentStatus
} from "../utils/harness";
import {
  resolveAtomicHarnessSwitchPayload,
  type SwitchSessionHarnessOptions
} from "../utils/harnessModelSelection";
import {
  applyTaskCompleted,
  applyTaskDiscarded,
  applyTaskDispatched,
  applyTaskMerged,
  applyTaskProgress,
  applyWorktreeReady,
  formatCancelTaskFeedback,
  isAgentTaskActive,
  resolveAgentTaskOutOfScope,
  resolveAgentTaskRoleLabel,
  resolveAgentTaskStatusMeta,
  resolveBackgroundStopTurnId,
  upsertAgentTask
} from "../utils/agentTasks";
import { readCollaborationModes, resolveComposerCollaborationMode } from "../utils/collaborationMode";
import { draftSubmitFeedback } from "../utils/taskDraft";
import { applyContextStatus, clearContextStatus } from "../utils/contextStatus";
import { onDemandToolGroupOptions, requestedToolGroups, toggleToolGroup } from "../utils/toolGroups";
import type { ContextStatusPayload, ToolGroupId } from "../types/contract";
import type { DraftPreview, DraftSubmitInput, DraftSubmitResult } from "../types/contract";
import {
  DEFAULT_ORCHESTRATION_PRESETS,
  DEFAULT_ORCHESTRATION_PROFILE,
  applyWorkflowRunDelta,
  buildWorkflowCheckpointSyncState,
  filterWorkflowRunsBySession,
  hasActiveWorkflowRun,
  mergeWorkflowRunLists,
  normalizeOrchestrationProfile,
  shouldRefreshCheckpointsOnWorkflowUpdate,
  triggerMarkdownDownload,
  upsertWorkflowRun,
  type WorkflowCheckpointSyncState
} from "../utils/orchestration";
import {
  isApprovalExpiredOrNotFoundError,
  isWorkerApproval,
  reconcileChatEntriesWithActiveApprovals,
  reconcileChatEntryApprovalStatus,
  removePendingApproval,
  settleChatEntryApprovalSubmitting,
  settleEndedTurnApprovals,
  settleEndedTurnPendingApprovals,
  upsertPendingApproval
} from "../utils/approvals";
import { isUncertainApprovalSubmitError } from "../utils/approvalDecision";
import { ApprovalSnapshotCoordinator } from "../utils/approvalSync";
import {
  MAX_CACHE_RECONCILE_PAGES,
  reconcileCachedTimeline,
  reconcileHistoryWithLiveTurnState,
  SessionLoadEpoch,
  SessionMessageCache,
  SessionTurnRuntimeState,
  type FetchedHistoryEntries,
  type SessionMessageSnapshot,
  type SessionTurnSnapshot
} from "../utils/sessionMessages";
import { settleEndedTurnTraces, terminalEndedAt } from "../utils/chatUi";
import { createFallbackWorkflowGraphsState } from "../utils/workflowGraph";
import { changeGlobalShortcut } from "../utils/globalShortcut";
import { sharedConnectionModelError } from "../utils/modelConnection";
import { modelCheckPhaseLabels, modelCheckSummary } from "../utils/modelCheck";
import {
  migrateDraftSessionReasoning,
  parseStoredReasoningMap,
  readStoredSessionReasoning,
  resolveComposerReasoningState,
  type StoredReasoningMap,
  writeStoredSessionReasoning
} from "../utils/reasoning";
import {
  isSupportedOpenCodeSharedModelVersion,
  openCodeSharedModelVersionError
} from "../../../common/opencode-version.ts";
import { createStreamBatcher, type StreamBatcher } from "../utils/streamBatch";
import { replayedGuidanceNotice, replayedGuidanceOriginalLost, type TurnInputAction } from "../utils/turnInput";
import { createResumeRefreshCoalescer } from "../utils/resumeCoalescer";
import {
  getWorkbenchVisibilitySnapshot,
  isWorkbenchVisible,
  subscribeWorkbenchWindowState
} from "./workbenchVisibility";

export { projectEventsToChatEntries };
import {
  EMPTY_ATTACHMENTS,
  MAX_SESSION_EVENTS,
  STREAM_FLUSH_INTERVAL_MS,
  DELIVERY_EDIT_TOOLS,
  appendCompactSessionEvent,
  normalizeReviewChecklistPayload,
  normalizeTablePreviewPayload,
  buildModelKey,
  compactSessionEventForState,
  detectInitialOsStyle,
  extractArtifactPreviewsFromEvents,
  loadSavedAttachmentDrafts,
  loadSavedDiscoveredContextCacheV2,
  parseModelKey,
  saveDiscoveredContextCacheV2,
  skippedRevertToast
} from "./workbenchHelpers";
import {
  initialHistory,
  type AppUpdateDownloadState,
  type HistoryState,
  type RunFocus,
  type WorkbenchContextValue
} from "./workbenchTypes";
export { buildModelKey, parseModelKey };
export type { AppUpdateDownloadState, HistoryState, WorkbenchContextValue };

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

/** 审批快照拉取失败后的有界退避重试（毫秒）；用尽后停止，保留“重新检查”入口。 */
const APPROVAL_RESYNC_DELAYS = [500, 1000, 2000] as const;
/** 主 Agent 提前退出后的收口汇总请求；由用户点击发起，按任务 ID 回读结果而不是重新派单。 */
const BACKGROUND_SUMMARY_PROMPT =
  "后台子 Agent 已全部结束。请按任务 ID 读取并核对各子 Agent 的结果（含失败或被中止的任务），汇总结论与改动并给出最终答复；不要重新派单。";


export const WorkbenchProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // 1. 界面外观状态
  const appearanceState = useAppearance();
  const [osStyle, setOsStyle] = useState<"mac" | "win">(() => {
    const platform = typeof navigator === "undefined"
      ? ""
      : `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`;
    return /mac|iphone|ipad|ipod/iu.test(platform) ? "mac" : "win";
  });
  const [mainView, setMainView] = useState<"chat" | "studio" | "tasks" | "assistant">("chat");
  const [assistantActiveTab, setAssistantActiveTab] = useState<"topics" | "memory" | "watches" | "drafts">("topics");
  const openAssistantSpace = useCallback((tab: "topics" | "memory" | "watches" | "drafts") => {
    setAssistantActiveTab(tab);
    setMainView("assistant");
  }, []);
  const selectRequestRef = useRef(0);
  const [studioMode, setStudioMode] = useState<"design" | "runtime">("design");
  const [studioSelectedNodeId, setStudioSelectedNodeId] = useState<string | null>(null);
  const [studioSelectedRunId, setStudioSelectedRunId] = useState<string | null>(null);
  const [dagStudioOpen, setDagStudioOpen] = useState(false);
  const dagStudioRequestIdRef = useRef(0);
  const [dagStudioTarget, setDagStudioTarget] = useState<{ runId?: string; nodeId?: string; requestId: number } | null>(null);
  const [rightCollapsed, setRightCollapsed] = useState(
    () => localStorage.getItem("creaone.panelOpen") !== "true"
  );
  const [deliverable, setDeliverable] = useState<DeliverableSelection | null>(null);
  const deliverableOpenIdRef = useRef(0);
  const closeDeliverable = useCallback(() => setDeliverable(null), []);
  const [rightTab, setRightTab] = useState<RightTabType>("overview");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabType>("plugins");
  const [storageRequest, setStorageRequest] = useState<{
    sessionId: string; scope: "session" | "all"; selection?: string[]; expandFiles?: boolean; nonce: number;
  } | null>(null);

  // 2. Runtime 连接状态
  const [runtimeStatus, setRuntimeStatus] = useState<"connecting" | "online" | "offline">("connecting");
  /** 首屏会话与全局配置加载完成、界面已可交互；macOS 更新就绪回执以此为准。 */
  const [workbenchReady, setWorkbenchReady] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeBaseUrl, setRuntimeBaseUrl] = useState("");
  const [health, setHealth] = useState<HealthData | null>(null);

  // 3. 核心业务数据
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const sessionListRevision = useRef(0);
  const [runFocus, setRunFocus] = useState<RunFocus | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeScene, setActiveScene] = useState<SceneType>("coding");
  const [activePermissionMode, setActivePermissionMode] = useState<PermissionMode>("standard");
  const [scenes, setScenes] = useState<SceneConfig[]>(BUILTIN_SCENES);
  // 场景配置是否已从服务端完整加载：冷启动 scenes 只是出厂兜底，未就绪时
  // 「用户未配置场景默认」是未知，右栏不得据此结算首次落点（见 RightPanel）。
  const [scenesLoaded, setScenesLoaded] = useState(false);
  const [agentConfig, setAgentConfig] = useState<AgentRuntimeConfig>(DEFAULT_AGENT_CONFIG);
  const [sessionGroupMode, setSessionGroupMode] = useState<SessionGroupMode>("space");
  const [collapsedSpaces, setCollapsedSpaces] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState("");

  const [sourceTask, setSourceTask] = useState<WorkbenchContextValue["sourceTask"]>(null);
  const [history, setHistory] = useState(initialHistory);
  const historyRef = useRef(history);
  historyRef.current = history;
  const pageRequest = useRef(0);
  const [chatEntries, publishChatEntries] = useState<ChatEntry[]>([]);
  const [chatEntriesRef] = useState(() => createChatFeed(publishChatEntries));
  const setChatEntries = chatEntriesRef.update;

  const [pendingApprovals, setPendingApprovalsState] = useState<PendingApprovalRecord[]>([]);
  const pendingApprovalsRef = useRef<PendingApprovalRecord[]>([]);
  const [resolvingApprovalIds, setResolvingApprovalIds] = useState<Record<string, boolean>>({});
  const resolvingApprovalIdsRef = useRef<Record<string, boolean>>({});
  const uncertainApprovalIdsRef = useRef<Set<string>>(new Set());
  const markApprovalResolving = useCallback((approvalId: string, submitting: boolean) => {
    const current = resolvingApprovalIdsRef.current;
    if (submitting) {
      if (current[approvalId]) return false;
      resolvingApprovalIdsRef.current = { ...current, [approvalId]: true };
    } else {
      if (!current[approvalId]) return true;
      const next = { ...current };
      delete next[approvalId];
      resolvingApprovalIdsRef.current = next;
    }
    setResolvingApprovalIds(resolvingApprovalIdsRef.current);
    return true;
  }, []);
  const [loadingSessionData, setLoadingSessionData] = useState(false);
  const loadingSessionDataRef = useRef(loadingSessionData);
  loadingSessionDataRef.current = loadingSessionData;
  const [loadingSessionMessages, setLoadingSessionMessages] = useState(false);
  const loadingSessionMessagesRef = useRef(loadingSessionMessages);
  loadingSessionMessagesRef.current = loadingSessionMessages;
  const [approvalLoadState, setApprovalLoadStateState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const approvalLoadStateRef = useRef(approvalLoadState);
  const setPendingApprovals = useCallback((action: React.SetStateAction<PendingApprovalRecord[]>) => {
    const current = pendingApprovalsRef.current;
    const next = typeof action === "function" ? action(current) : action;
    pendingApprovalsRef.current = next;
    setPendingApprovalsState(next);
  }, []);
  const setApprovalLoadState = useCallback((next: "idle" | "loading" | "ready" | "error") => {
    approvalLoadStateRef.current = next;
    setApprovalLoadStateState(next);
  }, []);
  const [streamingTurnId, setStreamingTurnId] = useState<string | null>(null);
  const [stoppingTurnId, setStoppingTurnId] = useState<string | null>(null);
  const [stoppingBackgroundWorkers, setStoppingBackgroundWorkers] = useState(false);
  const [sessionStatsMap, setSessionStatsMap] = useState<Record<string, SessionStats>>({});
  const [compactingSession, setCompactingSession] = useState(false);
  // 每个会话最近一次上下文衔接状态，只由运行时的 context_status 事件改写。
  const [contextStatusMap, setContextStatusMap] = useState<Record<string, ContextStatusPayload>>({});
  // 下一次发送时按需加载的工具组；发送后清空，不改变全局插件开关。
  const [pendingToolGroups, setPendingToolGroups] = useState<ToolGroupId[]>([]);
  const [attachmentDrafts, setAttachmentDrafts] = useState<AttachmentDraftMap>(() =>
    loadSavedAttachmentDrafts()
  );
  const activeDraftKey = draftKeyForSession(activeSessionId);
  const attachments = attachmentDrafts[activeDraftKey] ?? EMPTY_ATTACHMENTS;
  const [selectedSkillDrafts, setSelectedSkillDrafts] = useState<SkillDraftMap>({});
  const selectedSkillDraftsRef = useRef<SkillDraftMap>({});
  const selectedSkillId = skillDraftFor(selectedSkillDrafts, activeDraftKey);
  const commitSelectedSkillDrafts = useCallback(
    (updater: (prev: SkillDraftMap) => SkillDraftMap) => {
      const next = updater(selectedSkillDraftsRef.current);
      if (next === selectedSkillDraftsRef.current) return;
      selectedSkillDraftsRef.current = next;
      setSelectedSkillDrafts(next);
    },
    []
  );
  const setSelectedSkillId = useCallback(
    (skillId: string | null) => {
      const draftKey = draftKeyForSession(activeSessionIdRef.current);
      commitSelectedSkillDrafts((prev) => setSkillDraft(prev, draftKey, skillId));
    },
    [commitSelectedSkillDrafts]
  );
  const [cacheDirty, setCacheDirty] = useState(false);

  const [snapshots, setSnapshots] = useState<FileSnapshot[]>([]);
  const [checkpoints, setCheckpoints] = useState<GitCheckpoint[]>([]);
  const [sessionTasks, setSessionTasks] = useState<AgentTaskRecord[]>([]);
  // 供 SSE 处理器同步读取最新任务快照；后台 Worker 的计数与落定判断都以服务端任务记录为准。
  const sessionTasksRef = useRef<AgentTaskRecord[]>([]);
  useEffect(() => {
    sessionTasksRef.current = sessionTasks;
  }, [sessionTasks]);
  const [taskProgress] = useState(createTaskProgress);
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>(DEFAULT_HARNESS_LIST);
  const [acpPresets, setAcpPresets] = useState<AcpHarnessPreset[]>(DEFAULT_ACP_PRESETS);
  const [probingHarnessId, setProbingHarnessId] = useState<HarnessId | null>(null);
  const [switchingHarness, setSwitchingHarness] = useState(false);
  const [draftHarnessId, setDraftHarnessId] = useState<HarnessId>("creaone-native");
  const draftHarnessIdRef = useRef<HarnessId>("creaone-native");
  draftHarnessIdRef.current = draftHarnessId;
  const [harnessModelsMap, setHarnessModelsMap] = useState<Record<string, { sessionId: string; modelId: string }>>({});
  const [harnessProvidersMap, setHarnessProvidersMap] = useState<Record<string, {
    sessionId: string;
    providerId: string;
    modelSource?: "default" | "native" | "creaone";
  }>>({});
  const [orchestrationPresets, setOrchestrationPresets] = useState<OrchestrationPreset[]>(
    DEFAULT_ORCHESTRATION_PRESETS
  );
  const [orchestrationProfile, setOrchestrationProfile] = useState<OrchestrationProfile>(
    DEFAULT_ORCHESTRATION_PROFILE
  );
  const [workflowGraphsState, setWorkflowGraphsState] = useState<WorkflowGraphsState>(() =>
    createFallbackWorkflowGraphsState(DEFAULT_ORCHESTRATION_PRESETS, DEFAULT_ORCHESTRATION_PROFILE)
  );
  const [sessionWorkflows, setSessionWorkflows] = useState<WorkflowRun[]>([]);
  const [sessionEvents, setSessionEvents] = useState<SessionEventRecord[]>([]);
  const [tablePreviews, setTablePreviews] = useState<TablePreviewPayload[]>([]);
  const [tablePreviewTurnIds, setTablePreviewTurnIds] = useState<(string | undefined)[]>([]);
  const [tablePreviewEventIds, setTablePreviewEventIds] = useState<(string | undefined)[]>([]);
  const [diffFocusRequest, setDiffFocusRequest] = useState<WorkbenchContextValue["diffFocusRequest"]>(null);
  const [tableFocusRequest, setTableFocusRequest] = useState<WorkbenchContextValue["tableFocusRequest"]>(null);
  const evidenceFocusNonceRef = useRef(0);
  const pendingReview = useRef<Promise<SavedReview> | null>(null);
  const [savingReview, setSavingReview] = useState(false);
  const [reviewChecklists, setReviewChecklists] = useState<SavedReview[]>([]);
  const [models, setModels] = useState<ModelProvider[]>([]);
  const [agentModelConnections, setAgentModelConnections] = useState<PublicAgentModelConnection[]>([]);
  const [agentModelConnectionsLoaded, setAgentModelConnectionsLoaded] = useState(false);
  const [discoveredContextCacheV2, setDiscoveredContextCacheV2] = useState<
    Record<string, DiscoveredContextCacheEntryV2>
  >(() => loadSavedDiscoveredContextCacheV2());
  const discoveredContextWindows = useMemo(
    () => extractDiscoveredContextMap(discoveredContextCacheV2),
    [discoveredContextCacheV2]
  );
  const [modelContextWindows, setModelContextWindows] = useState<
    Record<string, ModelContextWindowItem>
  >({});
  const [modelContextWindowsLoaded, setModelContextWindowsLoaded] = useState(false);
  const [selectedModelKeyState, setSelectedModelKeyState] = useState<string>("");
  const selectedModelKey = selectedModelKeyState;

  // 每个「会话 + Agent」单独记忆思考等级，默认 auto（跟随模型）；兼容旧版单层存储格式。
  const [reasoningBySession, setReasoningBySession] = useState<StoredReasoningMap>(() => {
    try {
      return parseStoredReasoningMap(localStorage.getItem("creaone.reasoning.bySession"));
    } catch {
      return {};
    }
  });
  const persistReasoningMap = useCallback((updater: (prev: StoredReasoningMap) => StoredReasoningMap) => {
    setReasoningBySession((prev) => {
      const next = updater(prev);
      if (next === prev) return prev;
      try {
        localStorage.setItem("creaone.reasoning.bySession", JSON.stringify(next));
      } catch {
        // 本机存储不可用时忽略持久化失败
      }
      return next;
    });
  }, []);
  const [magpieStatus, setMagpieStatus] = useState<MagpieStatusData | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [plugins, setPlugins] = useState<ExtensionPlugin[]>([]);
  const [skills, setSkills] = useState<ExtensionSkill[]>([]);
  const [teamBundleConfig, setTeamBundleConfig] = useState<TeamBundleConfig | null>(null);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [platformInfo, setPlatformInfo] = useState<{
    platform: "win32" | "darwin" | "linux";
    version: string;
  } | null>(null);
  const [browserState, setBrowserState] = useState<BrowserSessionState | null>(null);
  const [browserBusy, setBrowserBusy] = useState(false);
  const [desktopState, setDesktopState] = useState<DesktopPublicState | null>(null);
  const [resolvingDesktopHandoff, setResolvingDesktopHandoff] = useState(false);
  const [updateConfig, setUpdateConfig] = useState<UpdateConfig | null>(null);
  const [updateCheckResult, setUpdateCheckResult] = useState<UpdateCheckResult | null>(null);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(() => {
    try { return localStorage.getItem("creaone.update.dismissedVersion"); } catch { return null; }
  });
  const updateBannerDismissed = Boolean(updateCheckResult?.hasUpdate
    && dismissedUpdateVersion === updateCheckResult.latestVersion);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [savingUpdateConfig, setSavingUpdateConfig] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [appUpdateDownload, setAppUpdateDownload] = useState<AppUpdateDownloadState | null>(null);
  const [updateRollback, setUpdateRollback] = useState<MacUpdateRollbackResult | null>(null);
  const [updateRollbackBannerDismissed, setUpdateRollbackBannerDismissed] = useState(false);
  const [desktopConfig, setDesktopConfig] = useState<DesktopConfig | null>(null);
  const [costDisplayConfig, setCostDisplayConfig] = useState<import("../types/contract").CostDisplayConfig>({
    displayCurrency: "USD",
    exchangeRateMode: "auto",
    manualUsdToCnyRate: null,
  });
  const [exchangeRateStatus, setExchangeRateStatus] = useState<import("../types/contract").ExchangeRateStatus | null>(null);
  const [savingCostDisplay, setSavingCostDisplay] = useState(false);
  const appShortcuts = useMemo(
    () => resolveAppShortcuts(desktopConfig?.appShortcuts, osStyle),
    [desktopConfig?.appShortcuts, osStyle]
  );
  const [savingGlobalShortcut, setSavingGlobalShortcut] = useState(false);
  const [savingTrayLowMemory, setSavingTrayLowMemory] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const skillUnavailableNoticeKeysRef = useRef(new Set<string>());

  const startupUpdateCheckedRef = useRef(false);
  const updateReadyAcknowledgedRef = useRef(false);
  const updateRollbackLoaderRef = useRef<(() => Promise<MacUpdateRollbackResult | null>) | null>(null);
  const updateRollbackShownRef = useRef(false);

  const skillsRef = useRef<ExtensionSkill[]>(skills);
  skillsRef.current = skills;
  const scenesRef = useRef<SceneConfig[]>(scenes);
  scenesRef.current = scenes;
  const agentConfigRef = useRef<AgentRuntimeConfig>(agentConfig);
  agentConfigRef.current = agentConfig;
  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const workspacesRef = useRef<Workspace[]>(workspaces);
  workspacesRef.current = workspaces;
  const workspaceConfirmedOrderRef = useRef<Workspace[]>(workspaces);
  const workspaceListRevisionRef = useRef(0);
  const workspaceReorderRequestRef = useRef(0);
  const workspaceReorderChainRef = useRef<Promise<void>>(Promise.resolve());
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const activeWorkspaceIdRef = useRef<string | null>(null);
  activeWorkspaceIdRef.current = activeWorkspaceId;
  const openDeliverable = useCallback((sessionId: string, path: string, location?: CodeLocation, context?: import("../types/contract").DeliverableContext) => {
    if (activeSessionIdRef.current !== sessionId) return;
    setDeliverable(nextDeliverableSelection(sessionId, path, location, ++deliverableOpenIdRef.current, context));
    setRightCollapsed(false);
  }, []);
  // G04：attachmentDraftsRef 作为同步权威来源，仅在初始化与 commitAttachmentDrafts/clearAllDrafts 中更新，
  // 禁止在渲染期覆盖，避免 React 推迟执行 setState updater 时导致异步上传读回过期状态。
  const attachmentDraftsRef = useRef<AttachmentDraftMap>(attachmentDrafts);
  const pushToastRef = useRef<(text: string, kind?: "info" | "error") => void>(() => {});
  const storageWarnedRef = useRef<{ text: boolean; attachments: boolean }>({ text: false, attachments: false });
  // R11：用恢复时的对应正文时间戳或当前加载时间初始化，避免首次编辑新文本误淘汰纯附件草稿。
  const attachmentUpdatedAtRef = useRef<Record<string, number> | null>(null);
  if (attachmentUpdatedAtRef.current === null) {
    const initial: Record<string, number> = {};
    const textUpdatedAt = composerTextStore.getUpdatedAtMap();
    const baseTs = Date.now();
    for (const [key, list] of Object.entries(attachmentDrafts)) {
      if (list.length > 0) {
        initial[key] = textUpdatedAt[key] ?? baseTs;
      }
    }
    attachmentUpdatedAtRef.current = initial;
  }
  const getAttachmentUpdatedAt = () => attachmentUpdatedAtRef.current ?? (attachmentUpdatedAtRef.current = {});
  const pendingAttachmentFilesRef = useRef<Map<string, File>>(new Map());
  const ensuringSessionPromiseRef = useRef<Promise<string | null> | null>(null);
  const runtimeStatusRef = useRef(runtimeStatus);
  runtimeStatusRef.current = runtimeStatus;
  const harnessesRef = useRef<HarnessInfo[]>(harnesses);
  harnessesRef.current = harnesses;
  const draftHarnessManualRef = useRef(false);
  const streamFirstDeltaAtRef = useRef<number | null>(null);
  const streamSamplesRef = useRef<Array<{ at: number; weight: number }>>([]);
  const streamLastEstimateAtRef = useRef<number>(0);
  const approvalSnapshotRef = useRef<ApprovalSnapshotCoordinator | null>(null);
  approvalSnapshotRef.current ??= new ApprovalSnapshotCoordinator();
  const markPendingApprovalsChanged = useCallback(() => {
    approvalSnapshotRef.current!.markChanged();
  }, []);
  const approvalResyncTimerRef = useRef<number | null>(null);
  const approvalResyncSessionRef = useRef<string | null>(null);
  const approvalResyncAttemptRef = useRef<number>(0);
  /** 取消待执行的审批自动重试（切换会话、重置当前会话或组件卸载时调用）。 */
  const clearApprovalResync = useCallback(() => {
    if (approvalResyncTimerRef.current !== null) {
      window.clearTimeout(approvalResyncTimerRef.current);
      approvalResyncTimerRef.current = null;
    }
    approvalResyncSessionRef.current = null;
    approvalResyncAttemptRef.current = 0;
  }, []);
  const resolvePendingDraftHarness = useCallback(() => {
    const preferred = draftHarnessManualRef.current
      ? draftHarnessIdRef.current
      : agentConfigRef.current.defaultHarnessId;
    return resolveDefaultHarnessId(preferred, harnessesRef.current);
  }, []);
  const resetPendingDraftHarness = useCallback(() => {
    draftHarnessManualRef.current = false;
    const resolved = resolveDefaultHarnessId(
      agentConfigRef.current.defaultHarnessId,
      harnessesRef.current
    );
    draftHarnessIdRef.current = resolved;
    setDraftHarnessId(resolved);
  }, []);
  const streamHasServerMetricsRef = useRef<boolean>(false);
  /** 当前会话的流式增量攒批器；会话之外的动作（如中断）要先把它攒下的增量应用掉 */
  const streamBatchRef = useRef<StreamBatcher | null>(null);
  const workflowCheckpointSyncRef = useRef<Record<string, WorkflowCheckpointSyncState>>({});
  const sessionWorkflowsRef = useRef<WorkflowRun[]>([]);
  sessionWorkflowsRef.current = sessionWorkflows;
  const commitWorkflowRuns = useCallback((
    sessionId: string,
    incoming: readonly WorkflowRun[]
  ) => {
    if (activeSessionIdRef.current !== sessionId) return;
    setSessionWorkflows((prev) => {
      const next = mergeWorkflowRunLists(prev, incoming, sessionId);
      sessionWorkflowsRef.current = next;
      return next;
    });
  }, []);
  const workflowResyncRef = useRef<Set<string>>(new Set());
  const sessionLoadEpochRef = useRef<SessionLoadEpoch | null>(null);
  sessionLoadEpochRef.current ??= new SessionLoadEpoch();
  const sessionMessageCacheRef = useRef<SessionMessageCache | null>(null);
  sessionMessageCacheRef.current ??= new SessionMessageCache(12);
  const hydratedSessionIdsRef = useRef<Set<string>>(new Set());
  const sessionTurnRuntimeRef = useRef<SessionTurnRuntimeState | null>(null);
  sessionTurnRuntimeRef.current ??= new SessionTurnRuntimeState();
  const sessionDetailAbortRef = useRef<AbortController | null>(null);
  // 迟到的普通会话创建或导入仍写入列表，不能覆盖用户之后选择的 Bot 或会话。
  const selectionRevision = useRef(0);
  useEffect(() => {
    if (mainView === "assistant") selectionRevision.current++;
  }, [mainView]);
  /** 同步更新活跃会话 Ref 并立即中断旧会话详情请求与待应用的流式增量，消除切换竞态。 */
  const switchActiveSessionId = useCallback((nextId: string | null) => {
    selectionRevision.current++;
    clearApprovalResync();
    setRunFocus(null);
    activeSessionIdRef.current = nextId;
    streamBatchRef.current?.clear();
    sessionLoadEpochRef.current!.activate(nextId);
    sessionDetailAbortRef.current?.abort();
    sessionDetailAbortRef.current = null;
    setActiveSessionId(nextId);
  }, [clearApprovalResync]);

  useEffect(() => {
    if (!activeSessionId || loadingSessionMessages || !hydratedSessionIdsRef.current.has(activeSessionId)) return;
    sessionMessageCacheRef.current!.set(activeSessionId, {
      liveEntries: chatEntriesRef.current,
      history
    });
  }, [activeSessionId, chatEntries, history, loadingSessionMessages]);

  /** 卸载时取消未执行的审批自动重试，避免定时器在 Provider 销毁后触发 setState。 */
  useEffect(() => () => clearApprovalResync(), [clearApprovalResync]);

  useEffect(() => {
    composerTextStore.setRetainedKeysResolver((textUpdatedAt) =>
      selectRetainedDraftKeys(textUpdatedAt, getAttachmentUpdatedAt()),
    );
    // P2：向 composerTextStore 暴露附件内存快照，单次 setItem 原子提交正文与附件，物理消除双键写入撕裂窗口。
    composerTextStore.setAttachmentSnapshotProvider(() => ({
      map: attachmentDraftsRef.current,
      updatedAtByKey: getAttachmentUpdatedAt(),
    }));
    composerTextStore.setPersistStatusListener((result) => {
      if (!result.ok) {
        if (!storageWarnedRef.current.text) {
          storageWarnedRef.current.text = true;
          pushToastRef.current(
            "本地存储空间不足，已保留原有已保存草稿与附件快照；未落盘修改仅在内存中，关闭前请先复制或导出",
            "error",
          );
        }
      } else if (result.degradedTruncation) {
        pushToastRef.current(
          "本地存储空间不足，当前超长草稿已按 20,000 字符降级保存（未编辑的其他草稿完整保留）",
          "error",
        );
      } else if (result.ok) {
        storageWarnedRef.current.text = false;
      }
    });
    return () => {
      composerTextStore.setRetainedKeysResolver(null);
      composerTextStore.setAttachmentSnapshotProvider(null);
      composerTextStore.setPersistStatusListener(null);
    };
  }, []);

  useEffect(() => {
    return window.creaoneHost?.onTraySleepPrepare?.(() => {
      // H01：休眠前统一走单事务 flush，确保正文与附件同版提交。
      composerTextStore.flush();
      patchTraySnapshot({
        activeSessionId: activeSessionIdRef.current ?? undefined,
        activeWorkspaceId: activeWorkspaceIdRef.current ?? undefined
      });
    });
  }, []);

  /** 发送全局 Toast；计时与悬停暂停由 ToastContainer 管理。 */
  const pushToast = useCallback((text: string, kind: "info" | "error" = "info") => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev, { id, text, kind }].slice(-3));
  }, []);
  pushToastRef.current = pushToast;

  // 恢复草稿附件时校验工作区可读性/完整性；发现缺失附件立即显式提示用户重新选择。
  const checkedRestoredAttachmentsRef = useRef(false);
  useEffect(() => {
    if (checkedRestoredAttachmentsRef.current) return;
    checkedRestoredAttachmentsRef.current = true;
    const rawEntries = attachmentDraftsRef.current;
    const missing: string[] = [];
    for (const list of Object.values(rawEntries)) {
      const { missingNames } = partitionRestoredAttachments(list, (att) => {
        if (att.status !== "ready") return false;
        if (att.kind === "file" && att.path) return Boolean(att.path.trim());
        return Boolean(att.id && att.name);
      });
      missing.push(...missingNames);
    }
    if (missing.length > 0) {
      pushToast(`部分恢复的草稿附件已不可用，请重新选择：${[...new Set(missing)].slice(0, 3).join("、")}`, "error");
    }
  }, [pushToast]);
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const { usage, updateUsage, loadUsage } = useUsageFeed(activeSessionIdRef, pushToast);
  const usageActions = useMemo(() => ({
    refreshSessionUsage: loadUsage,
  }), [loadUsage]);
  const [queue, setQueue] = useState<MessageQueue | null>(null);
  const applyQueue = useCallback((next: MessageQueue) => {
    if (next.sessionId !== activeSessionIdRef.current) return;
    setQueue((prev) => prev?.sessionId === next.sessionId && prev.revision >= next.revision ? prev : next);
  }, []);
  const appendTurnInstruction = useCallback((turnId: string, id: string, content: string) => {
    setChatEntries((prev) => {
      let matched = false;
      const next = prev.map((entry) => {
        if (entry.role !== "assistant" || entry.turnId !== turnId) return entry;
        matched = true;
        if (entry.instructions?.some((item) => item.id === id)) return entry;
        return { ...entry, instructions: [...(entry.instructions ?? []), { id, content }] };
      });
      if (!matched) return prev;
      return next;
    });
  }, []);
  const refreshQueue = useCallback(async (sid: string) => {
    try {
      applyQueue(await apiClient.getQueue(sid));
    } catch {
      if (sid === activeSessionIdRef.current) pushToast("无法同步指令队列", "error");
    }
  }, [applyQueue, pushToast]);
  const [turnInput, setTurnInput] = useState<TurnInputSnapshot | null>(null);
  const turnInputRequestRef = useRef(0);
  /** 响应丢失、尚未确认是否登记的那一次请求；相同内容重试时复用同一标识，保证只登记一条。 */
  const unconfirmedRequests = useRef(new Map<string, { key: string; requestId: string }>());
  const requestIdFor = useCallback((kind: "stop" | "guide", key: string) => {
    const previous = unconfirmedRequests.current.get(kind);
    if (previous?.key === key) return previous.requestId;
    const requestId = `${kind}-${typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`}`;
    unconfirmedRequests.current.set(kind, { key, requestId });
    return requestId;
  }, []);
  /** 成功或被运行时明确拒绝都算有了结论；只有连接失败才保留标识，供相同内容的重试复用。 */
  const confirmRequest = useCallback((kind: "stop" | "guide", error?: unknown) => {
    if (!(error instanceof ApiError) || error.reason) unconfirmedRequests.current.delete(kind);
  }, []);
  /** 只采用最近一次查询的结果；事件频繁时较早的响应不能覆盖较新的状态。 */
  const refreshTurnInput = useCallback(async (sid: string) => {
    const request = ++turnInputRequestRef.current;
    try {
      const next = await apiClient.getTurnInput(sid);
      if (request !== turnInputRequestRef.current || activeSessionIdRef.current !== sid) return;
      setTurnInput(next);
    } catch {
      // 轮次状态同步失败不打断对话；下一次事件、重连或打开菜单时会重新读取。
    }
  }, []);
  const editQueue = useCallback(async (sid: string, change: Input<"queueEdit">) => {
    try {
      applyQueue(await apiClient.editQueue(sid, change));
      return true;
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "队列更新失败", "error");
      void refreshQueue(sid);
      return false;
    }
  }, [applyQueue, pushToast, refreshQueue]);

  /** 原子同步更新按会话键隔离的附件草稿：立即推进权威 ref，统一经 composerTextStore.flush() 同版提交（H01/G04） */
  const commitAttachmentDrafts = useCallback(
    (updater: (prev: AttachmentDraftMap) => AttachmentDraftMap) => {
      const prev = attachmentDraftsRef.current;
      const next = updater(prev);
      if (next === prev) return;
      const nowTs = Date.now();
      const attUpdatedAt = getAttachmentUpdatedAt();
      const changedKeys: string[] = [];
      for (const key of Object.keys(next)) {
        if (next[key] !== prev[key]) {
          attUpdatedAt[key] = nowTs;
          changedKeys.push(key);
        }
      }
      for (const key of Object.keys(prev)) {
        if (!(key in next)) {
          delete attUpdatedAt[key];
          changedKeys.push(key);
        }
      }
      attachmentDraftsRef.current = next;
      composerTextStore.flush(changedKeys);
      setAttachmentDrafts(next);
    },
    []
  );

  /** 将新建前草稿（文本 + 附件 + Skill 选择）迁移至新创建的会话 ID */
  const moveDraftsForNewSession = useCallback(
    (fromKey: string, toSessionId: string) => {
      if (!fromKey || !toSessionId || fromKey === toSessionId) return;
      composerTextStore.move(fromKey, toSessionId);
      persistReasoningMap((prev) => migrateDraftSessionReasoning(prev, toSessionId, fromKey));
      commitSelectedSkillDrafts((prev) => moveSkillDraft(prev, fromKey, toSessionId));
      commitAttachmentDrafts((prev) => {
        const source = prev[fromKey];
        if (!source || source.length === 0) return prev;
        const existingTarget = prev[toSessionId] ?? EMPTY_ATTACHMENTS;
        const merged = [...source];
        for (const item of existingTarget) {
          if (!merged.some((m) => m.id === item.id)) {
            merged.push(item);
          }
        }
        const next: AttachmentDraftMap = { ...prev, [toSessionId]: merged.slice(0, MAX_ATTACHMENTS_PER_MESSAGE) };
        delete next[fromKey];
        return next;
      });
    },
    [commitAttachmentDrafts, commitSelectedSkillDrafts, persistReasoningMap]
  );

  /** 清理单个已删除会话的草稿（文本 + 附件 + objectURL） */
  const dropSessionDrafts = useCallback(
    (sessionId: string) => {
      if (!sessionId) return;
      composerTextStore.drop(sessionId);
      commitSelectedSkillDrafts((prev) => dropSkillDrafts(prev, [sessionId]));
      const removed = attachmentDraftsRef.current[sessionId];
      if (removed && removed.length > 0) {
        for (const item of removed) {
          pendingAttachmentFilesRef.current.delete(item.id);
        }
        revokeAttachmentPreviewUrls(removed);
      }
      commitAttachmentDrafts((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
    },
    [commitAttachmentDrafts, commitSelectedSkillDrafts]
  );

  /** 按当前全量有效会话 ID 裁剪已失效的持久化草稿 */
  const pruneAllDrafts = useCallback(
    (validSessionIds: ReadonlySet<string>) => {
      composerTextStore.prune(validSessionIds);
      const staleSkillKeys = Object.keys(selectedSkillDraftsRef.current).filter(
        (key) => !validSessionIds.has(key)
      );
      if (staleSkillKeys.length > 0) {
        commitSelectedSkillDrafts((prev) => dropSkillDrafts(prev, staleSkillKeys));
      }
      const staleKeys = Object.keys(attachmentDraftsRef.current).filter(
        (key) => key !== NEW_SESSION_DRAFT_KEY && !validSessionIds.has(key)
      );
      if (staleKeys.length === 0) return;
      for (const key of staleKeys) {
        const list = attachmentDraftsRef.current[key];
        if (list && list.length > 0) {
          for (const item of list) {
            pendingAttachmentFilesRef.current.delete(item.id);
          }
          revokeAttachmentPreviewUrls(list);
        }
      }
      commitAttachmentDrafts((prev) => {
        let changed = false;
        const next: AttachmentDraftMap = { ...prev };
        for (const key of staleKeys) {
          if (key in next) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    },
    [commitAttachmentDrafts, commitSelectedSkillDrafts]
  );

  const fillEmptyDraft = useCallback((sessionId: string, text: string) => {
    if (!text.trim() || !sessionsRef.current.some(session => session.id === sessionId) ||
        composerTextStore.getText(sessionId) || composerTextStore.getQuotes(sessionId).length ||
        composerTextStore.getTruncatedFromLength(sessionId) !== null ||
        attachmentDraftsRef.current[sessionId]?.length || selectedSkillDraftsRef.current[sessionId]) return false;
    composerTextStore.setText(sessionId, text);
    return true;
  }, []);

  /** 清空全部本机草稿（文本 + 附件 + localStorage） */
  const clearAllDrafts = useCallback(() => {
    composerTextStore.clearAll();
    for (const list of Object.values(attachmentDraftsRef.current)) {
      revokeAttachmentPreviewUrls(list);
    }
    pendingAttachmentFilesRef.current.clear();
    attachmentUpdatedAtRef.current = {};
    attachmentDraftsRef.current = {};
    setAttachmentDrafts({});
    selectedSkillDraftsRef.current = {};
    setSelectedSkillDrafts({});
    try {
      localStorage.removeItem(COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY);
      localStorage.removeItem(COMPOSER_TEXT_STORAGE_KEY);
      localStorage.removeItem(COMPOSER_ATTACHMENTS_STORAGE_KEY);
    } catch {
      // 忽略清理异常
    }
    pushToast("已清空全部本机输入框草稿");
  }, [pushToast]);

  useEffect(() => {
    document.documentElement.setAttribute("data-os", osStyle);
  }, [osStyle]);

  useEffect(() => {
    if (window.creaoneHost?.getPlatformInfo) {
      void window.creaoneHost
        .getPlatformInfo()
        .then((info) => {
          setPlatformInfo(info);
          setOsStyle(info.platform === "darwin" ? "mac" : "win");
        })
        .catch(() => {
          void detectInitialOsStyle().then(setOsStyle);
        });
    } else {
      void detectInitialOsStyle().then(setOsStyle);
    }
  }, []);

  /**
   * 托盘释放窗口后，下载与安装仍由主进程继续。新窗口先订阅再查询主进程快照，
   * 恢复进度、就绪安装包与手动安装入口，避免重下或丢失取消操作。
   */
  useEffect(() => {
    const host = window.creaoneHost;
    if (!host?.getUpdateState) return;
    const applyTask = (state: UpdateTaskState | null) => {
      if (!state) {
        setAppUpdateDownload(null);
        return;
      }
      setAppUpdateDownload((prev) => ({
        taskId: state.taskId,
        phase: state.phase,
        version: state.version,
        received: state.received,
        total: state.total,
        bytesPerSecond:
          state.phase === "downloading" && prev?.taskId === state.taskId ? prev.bytesPerSecond : null,
        error: state.error,
        filePath: state.filePath,
        requiresManualInstall: state.requiresManualInstall === true
      }));
    };
    return observeUpdateTask(host, applyTask);
  }, []);

  /**
   * macOS 自动回滚结果只在恢复旧版后的首次读取时消费一次：提示失败并保留手动安装入口。
   * 旧版不读取该结果时，替换脚本会在等待超时后给出系统通知并清理结果文件。
   */
  useEffect(() => {
    const consume = window.creaoneHost?.consumeUpdateRollback;
    if (!consume) return;
    if (!updateRollbackLoaderRef.current) {
      updateRollbackLoaderRef.current = createOneTimeLoader(() => consume());
    }
    let cancelled = false;
    void updateRollbackLoaderRef.current().then((result) => {
      if (cancelled || !result || updateRollbackShownRef.current) return;
      updateRollbackShownRef.current = true;
      setUpdateRollback(result);
      setUpdateRollbackBannerDismissed(false);
      pushToast("更新失败，已恢复旧版", "error");
    }).catch(() => {
      // 读取回滚结果失败不影响旧版正常使用。
    });
    return () => { cancelled = true; };
  }, [pushToast]);

  /**
   * 新窗口恢复主进程更新任务时，本窗口可能还没有对应的检查结果（如关闭了启动自动检查），
   * 静默补查一次清单，让侧栏与更新页能展示恢复后的进度、就绪或手动安装入口。
   */
  const restoredUpdateVersion =
    appUpdateDownload && appUpdateDownload.phase !== "idle" ? appUpdateDownload.version : null;
  useEffect(() => {
    if (!restoredUpdateVersion || window.creaoneHost?.getUpdateCheckResult) return;
    if (updateCheckResult || checkingUpdate || updateError) return;
    // 开启启动自动检查时由启动检查负责填充结果，这里只补关闭自动检查的场景。
    if (!updateConfig || updateConfig.autoCheckOnStartup) return;
    let cancelled = false;
    void apiClient
      .checkAppUpdate()
      .then((res) => {
        if (cancelled) return;
        setUpdateCheckResult(res);
        setUpdateError(null);

      })
      .catch(() => {
        // 补查失败不打断主进程继续下载或安装。
      });
    return () => {
      cancelled = true;
    };
  }, [restoredUpdateVersion, updateCheckResult, updateConfig, checkingUpdate, updateError]);

  /** 应用内更新重启后确认新版本已生效，给出一次完成提示。 */
  useEffect(() => {
    const version = platformInfo?.version ?? health?.version;
    if (!version) return;
    try {
      const pending = localStorage.getItem("creaone.update.pendingVersion");
      if (!pending) return;
      localStorage.removeItem("creaone.update.pendingVersion");
      if (pending === version.replace(/^v/i, "")) {
        pushToast(`CreaOne 已更新到 v${version.replace(/^v/i, "")}`);
      }
    } catch {
      // 本地存储不可用时跳过完成提示。
    }
  }, [platformInfo?.version, health?.version, pushToast]);

  const toggleOsStyle = useCallback(() => {
    setOsStyle((prev) => (prev === "mac" ? "win" : "mac"));
  }, []);

  const toggleRightPanel = useCallback(() => {
    setRightCollapsed(!rightCollapsed);
    try {
      localStorage.setItem("creaone.panelOpen", String(rightCollapsed));
    } catch { /* 存储空间不足时仍允许切换面板 */ }
  }, [rightCollapsed]);

  const openSettings = useCallback((tab: SettingsTabType = "plugins") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  /** 拉取服务端权威模型上下文窗口解析清单（失败时降级本地离线估算） */
  const refreshModelContextWindows = useCallback(async () => {
    try {
      const res = await apiClient.listModelContextWindows();
      const rawItems = Array.isArray(res)
        ? (res as unknown as ModelContextWindowItem[])
        : Array.isArray(res?.items)
          ? res.items
          : [];
      const nextMap: Record<string, ModelContextWindowItem> = {};
      for (const item of rawItems) {
        if (item && typeof item.providerId === "string" && typeof item.modelId === "string") {
          nextMap[buildModelKey(item.providerId, item.modelId)] = item;
        }
      }
      setModelContextWindows(nextMap);
      setModelContextWindowsLoaded(true);
    } catch {
      setModelContextWindowsLoaded(false);
    }
  }, []);

  /** 切换当前模型并在在线时同步最新上下文窗口配置 */
  const setSelectedModelKey = useCallback(
    (key: string) => {
      setSelectedModelKeyState(key);
      const sessionKey = activeSessionIdRef.current ?? "__new_session__";
      const parsed = parseModelKey(key);
      const provider = parsed ? models.find((item) => item.id === parsed.providerId) : undefined;
      if (provider && parsed) {
        persistReasoningMap((prev) => {
          const requested = readStoredSessionReasoning(prev, sessionKey, "creaone-native");
          if (requested === "auto") return prev;
          const checked = resolveComposerReasoningState({
            harnessId: "creaone-native",
            modelSource: "native",
            modelId: parsed.modelId,
            providerApiType: provider.apiType,
            configuredReasoningLevels: provider.reasoningModels?.[parsed.modelId]?.levels,
            requestedLevel: requested
          });
          return checked.effectiveLevel === requested
            ? prev
            : writeStoredSessionReasoning(prev, sessionKey, "creaone-native", "auto");
        });
      }
      if (runtimeStatusRef.current === "online") {
        void refreshModelContextWindows();
      }
    },
    [models, persistReasoningMap, refreshModelContextWindows]
  );

  // 模型列表单独就绪，避免等待外部引擎探测时误显示“尚未配置”。
  const modelRequest = useRef(0);
  const loadModels = useCallback(async () => {
    const request = ++modelRequest.current;
    const [modelList, connections] = await Promise.all([
      apiClient.listModels().catch(() => null),
      apiClient.listAgentModelConnections().catch(() => null),
    ]);
    if (modelRequest.current !== request) return;
    if (modelList) setModels(modelList);
    if (Array.isArray(connections)) {
      setAgentModelConnections(connections);
      setAgentModelConnectionsLoaded(true);
    }
    if (!modelList) return;
    setSelectedModelKeyState((prev) => {
      if (prev) {
        const parsed = parseModelKey(prev);
        if (parsed && modelList.some((m) => m.id === parsed.providerId && m.models.includes(parsed.modelId))) {
          return prev;
        }
      }
      const def = modelList.find((m) => m.isDefault && m.models.length > 0) ?? modelList.find((m) => m.models.length > 0);
      return def ? buildModelKey(def.id, def.models[0]) : "";
    });
  }, []);

  const harnessListRequest = useRef(0);
  const applyHarnessList = useCallback((list: HarnessInfo[]) => {
    harnessesRef.current = list;
    setHarnesses(list);
    if (!activeSessionIdRef.current) {
      const resolved = resolvePendingDraftHarness();
      draftHarnessIdRef.current = resolved;
      setDraftHarnessId(resolved);
      return;
    }
    setDraftHarnessId((cur) => {
      const resolved = cur !== "creaone-native" && !list.some((h) => h.id === cur)
        ? resolveDefaultHarnessId(agentConfigRef.current.defaultHarnessId, list)
        : cur;
      draftHarnessIdRef.current = resolved;
      return resolved;
    });
  }, [resolvePendingDraftHarness]);

  /** 先应用上次探测缓存，再等待后台复检结果；启动阶段不阻塞其他全局配置。 */
  const loadHarnessList = useCallback(async (options?: { silent?: boolean }): Promise<HarnessInfo[]> => {
    const request = ++harnessListRequest.current;
    try {
      const quick = await apiClient.listHarnesses();
      if (request !== harnessListRequest.current) return quick;
      if (quick.length > 0) applyHarnessList(quick);
      const fresh = await apiClient.listHarnesses(true).catch(() => null);
      if (!fresh) return quick;
      if (request !== harnessListRequest.current) return fresh;
      if (fresh.length > 0) applyHarnessList(fresh);
      return fresh;
    } catch (err) {
      if (!options?.silent) {
        const msg = err instanceof Error ? err.message : "获取 Agent 引擎列表失败";
        pushToast(msg, "error");
      }
      return [];
    }
  }, [applyHarnessList, pushToast]);

  /** 普通列表请求会检查原生配置指纹；指纹未变时后端直接复用缓存。 */
  const syncHarnessList = useCallback(async () => {
    const request = ++harnessListRequest.current;
    try {
      const list = await apiClient.listHarnesses();
      if (request === harnessListRequest.current && list.length > 0) applyHarnessList(list);
    } catch {
      // 窗口恢复时静默保留当前列表，不打断正在进行的输入或运行。
    }
  }, [applyHarnessList]);

  /** 拉取模型、引擎列表、扩展、MCP、Magpie、团队配置包、记忆、场景、Agent 配置、更新配置与桌面配置 */
  const loadGlobalConfigs = useCallback(async (workspaceId?: string | null) => {
    const modelLoad = loadModels();
    void loadHarnessList({ silent: true });
    // Magpie 可能未启动或响应很慢，不阻塞模型、技能、工作空间等配置加载。
    void apiClient.getMagpieStatus()
      .then((status) => {
        setMagpieStatus(status);
        void refreshModelContextWindows();
      })
      .catch(() => {});
    const [
      contextWinRes,
      presetList,
      extData,
      memoryList,
      mcpList,
      bundleCfg,
      updateCfg,
      sceneList,
      agentCfg,
      orchPresets,
      orchProfile,
      graphsState,
      desktopCfg,
      costDisplayRes
    ] = await Promise.all([
      apiClient.listModelContextWindows().catch(() => null),
      apiClient.listAcpPresets().catch(() => [] as AcpHarnessPreset[]),
      apiClient.listExtensions().catch(() => ({ plugins: [], skills: [] })),
      apiClient.listMemories(workspaceId ?? undefined).catch(() => [] as MemoryItem[]),
      apiClient.listMcpServers().catch(() => [] as McpServer[]),
      apiClient.getTeamBundleConfig().catch(() => null),
      apiClient.getUpdateConfig().catch(() => null),
      apiClient.listScenes().catch(() => null),
      apiClient.getAgentConfig().catch(() => null),
      apiClient.listOrchestrationPresets().catch(() => null),
      apiClient.getOrchestrationProfile().catch(() => null),
      apiClient.listWorkflowGraphs().catch(() => null),
      apiClient.getDesktopConfig().catch(() => null),
      apiClient.getCostDisplaySettings().catch(() => null),
      modelLoad
    ]);

    if (contextWinRes !== null) {
      const rawItems = Array.isArray(contextWinRes)
        ? (contextWinRes as unknown as ModelContextWindowItem[])
        : Array.isArray(contextWinRes?.items)
          ? contextWinRes.items
          : [];
      const nextMap: Record<string, ModelContextWindowItem> = {};
      for (const item of rawItems) {
        if (item && typeof item.providerId === "string" && typeof item.modelId === "string") {
          nextMap[buildModelKey(item.providerId, item.modelId)] = item;
        }
      }
      setModelContextWindows(nextMap);
      setModelContextWindowsLoaded(true);
    } else {
      setModelContextWindowsLoaded(false);
    }
    if (presetList.length > 0) {
      setAcpPresets(presetList);
    }
    setPlugins(extData.plugins);
    setSkills(extData.skills);
    setMemories(memoryList);
    setMcpServers(mcpList);
    if (bundleCfg) {
      setTeamBundleConfig(bundleCfg);
    }
    if (updateCfg) {
      setUpdateConfig(updateCfg);
    }
    if (desktopCfg) {
      setDesktopConfig(desktopCfg);
    }
    if (costDisplayRes?.config && costDisplayRes?.exchangeRateStatus && Array.isArray(costDisplayRes.exchangeRateStatus.rates)) {
      setCostDisplayConfig(costDisplayRes.config);
      setExchangeRateStatus(costDisplayRes.exchangeRateStatus);
      setGlobalCostDisplayContext({
        displayCurrency: costDisplayRes.config.displayCurrency,
        rates: costDisplayRes.exchangeRateStatus.rates,
        rateStatus: costDisplayRes.exchangeRateStatus,
      });
    }
    if (sceneList && sceneList.length > 0) {
      setScenes(sceneList);
      scenesRef.current = sceneList;
      setScenesLoaded(true);
    }
    // 场景列表拉取失败/为空时不置就绪：保留未知状态，待下次成功加载再结算，
    // 不把出厂兜底误判为用户未配置。
    if (agentCfg) {
      const normalizedConfig: AgentRuntimeConfig = {
        ...agentCfg,
        defaultPermissionMode: normalizeDefaultPermissionMode(agentCfg.defaultPermissionMode),
        defaultHarnessId: normalizeDefaultHarnessId(agentCfg.defaultHarnessId)
      };
      agentConfigRef.current = normalizedConfig;
      setAgentConfig(normalizedConfig);
      if (!activeSessionIdRef.current) {
        setActivePermissionMode(normalizedConfig.defaultPermissionMode);
        if (!draftHarnessManualRef.current) {
          const resolved = resolveDefaultHarnessId(normalizedConfig.defaultHarnessId, harnessesRef.current);
          draftHarnessIdRef.current = resolved;
          setDraftHarnessId(resolved);
        }
      }
    }
    if (orchPresets && orchPresets.length > 0) {
      setOrchestrationPresets(orchPresets);
    }
    if (orchProfile) {
      setOrchestrationProfile(normalizeOrchestrationProfile(orchProfile));
    }
    if (graphsState && graphsState.graphs.length > 0) {
      setWorkflowGraphsState(graphsState);
    } else if (orchPresets || orchProfile) {
      setWorkflowGraphsState(
        createFallbackWorkflowGraphsState(
          orchPresets && orchPresets.length > 0 ? orchPresets : DEFAULT_ORCHESTRATION_PRESETS,
          orchProfile ? normalizeOrchestrationProfile(orchProfile) : DEFAULT_ORCHESTRATION_PROFILE
        )
      );
    }
  }, [loadHarnessList, loadModels, refreshModelContextWindows]);

  /** 将会话列表中携带的 stats 合并进本地遥测缓存 */
  const mergeSessionsStats = useCallback((list: Session[]) => {
    setSessionStatsMap((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const s of list) {
        if (s.stats) {
          next[s.id] = s.stats;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  /** 统一重置当前激活会话关联的视图与运行态内存数据，防止新建会话或空工作空间残留旧会话流水线 */
  const resetActiveSessionData = useCallback((cacheSessionId?: string | null) => {
    clearApprovalResync();
    // 缓存必须写到消息真正所属的会话；切换会话后再重置时，调用方需传入旧会话 ID，
    // 否则会把旧消息错写到新会话，导致导入/切换首屏短暂显示上一个会话的内容。
    const ownerSessionId = cacheSessionId === undefined ? activeSessionIdRef.current : cacheSessionId;
    if (ownerSessionId) {
      approvalSnapshotRef.current!.resetSessionLoad(ownerSessionId);
    }
    if (ownerSessionId && !loadingSessionMessagesRef.current && hydratedSessionIdsRef.current.has(ownerSessionId)) {
      sessionMessageCacheRef.current!.set(ownerSessionId, {
        liveEntries: chatEntriesRef.current,
        history: historyRef.current
      });
    }
    markPendingApprovalsChanged();
    setDeliverable(null);
    setSourceTask(null);
    sessionLoadEpochRef.current!.invalidate();
    setLoadingSessionData(false);
    setLoadingSessionMessages(false);
    setApprovalLoadState("idle");
    clearLocalStreamRate();
    setChatEntries([]);
    pageRequest.current++;
    setHistory(initialHistory);
    setPendingApprovals([]);
    setResolvingApprovalIds({});
    resolvingApprovalIdsRef.current = {};
    uncertainApprovalIdsRef.current.clear();
    setDiffFocusRequest(null);
    setTableFocusRequest(null);
    setSessionEvents([]);
    setSnapshots([]);
    setCheckpoints([]);
    setSessionTasks([]);
    setSessionWorkflows([]);
    taskProgress.clear();
    setTablePreviews([]);
    setTablePreviewTurnIds([]);
    setTablePreviewEventIds([]);
    setReviewChecklists([]);
    setBrowserState(null);
    setDesktopState(null);
    setStreamingTurnId(null);
    setStoppingTurnId(null);
    setStoppingBackgroundWorkers(false);
    setCacheDirty(false);
    setStudioSelectedNodeId(null);
    setStudioSelectedRunId(null);
    workflowCheckpointSyncRef.current = {};
  }, [clearApprovalResync, markPendingApprovalsChanged]);

  /** 快照确认后收敛提交锁：已消失的审批解锁；结果未知且仍挂起的解锁供人工重试（不自动重交）。 */
  const reconcileResolvingApprovalsOnSnapshot = useCallback((next: PendingApprovalRecord[]) => {
    const activeIds = new Set(next.map(item => item.approvalId));
    const previousResolving = resolvingApprovalIdsRef.current;
    const nextResolving: Record<string, boolean> = {};
    const releasedUncertainIds: string[] = [];
    for (const id of Object.keys(previousResolving)) {
      if (!activeIds.has(id)) {
        uncertainApprovalIdsRef.current.delete(id);
        continue;
      }
      if (uncertainApprovalIdsRef.current.delete(id)) {
        releasedUncertainIds.push(id);
        continue;
      }
      nextResolving[id] = true;
    }
    resolvingApprovalIdsRef.current = nextResolving;
    return { nextResolving, releasedUncertainIds };
  }, []);

  /** 以服务端当前挂起集合为准；同一会话只保留一个在途补拉，旧快照作废后合并重查。 */
  const syncPendingApprovalsWithOutcome = useCallback((sessionId: string) =>
    approvalSnapshotRef.current!.syncWithOutcome({
      sessionId,
      activeSessionId: () => activeSessionIdRef.current,
      load: id => apiClient.listPendingApprovals(id),
      apply: next => {
        clearApprovalResync();
        const { nextResolving, releasedUncertainIds } = reconcileResolvingApprovalsOnSnapshot(next);
        setPendingApprovals(next);
        setApprovalLoadState("ready");
        setResolvingApprovalIds(nextResolving);
        setChatEntries(prev => {
          let entries = reconcileChatEntriesWithActiveApprovals(prev, next);
          for (const id of releasedUncertainIds) {
            entries = settleChatEntryApprovalSubmitting(entries, id, false);
          }
          return entries;
        });
      }
    }), [clearApprovalResync, reconcileResolvingApprovalsOnSnapshot, setApprovalLoadState]);

  /**
   * 审批快照拉取失败后按共享有界退避预算自动重试，避免并发触发后无人接管导致发送一直卡死。
   * 仅在仍停留在目标会话且无更新的 ready 结果时才写入 error 并继续退避。
   */
  const scheduleApprovalResync = useCallback((sessionId: string, options?: { immediate?: boolean; resetBudget?: boolean }) => {
    if (approvalResyncTimerRef.current !== null) {
      window.clearTimeout(approvalResyncTimerRef.current);
      approvalResyncTimerRef.current = null;
    }
    if (options?.resetBudget || approvalResyncSessionRef.current !== sessionId) {
      approvalResyncSessionRef.current = sessionId;
      approvalResyncAttemptRef.current = 0;
    }
    const run = () => {
      approvalResyncTimerRef.current = null;
      if (activeSessionIdRef.current !== sessionId) return;
      void syncPendingApprovalsWithOutcome(sessionId).then((outcome) => {
        if (activeSessionIdRef.current !== sessionId) return;
        // 已有更新的成功快照或过期失败不得把 ready 覆盖回 error。
        if (outcome.applied || outcome.stale || approvalLoadStateRef.current === "ready") return;
        if (!approvalSnapshotRef.current!.canMarkError(sessionId, activeSessionIdRef.current, outcome.request)) return;
        if (approvalResyncAttemptRef.current >= APPROVAL_RESYNC_DELAYS.length) {
          if (approvalSnapshotRef.current!.markLoadError(sessionId, activeSessionIdRef.current, outcome.request)) {
            setApprovalLoadState("error");
          }
          return;
        }
        const delay = APPROVAL_RESYNC_DELAYS[approvalResyncAttemptRef.current];
        approvalResyncAttemptRef.current += 1;
        approvalResyncTimerRef.current = window.setTimeout(run, delay);
      });
    };
    if (options?.immediate) {
      run();
    } else {
      if (approvalResyncAttemptRef.current >= APPROVAL_RESYNC_DELAYS.length) return;
      const delay = APPROVAL_RESYNC_DELAYS[approvalResyncAttemptRef.current];
      approvalResyncAttemptRef.current += 1;
      approvalResyncTimerRef.current = window.setTimeout(run, delay);
    }
  }, [setApprovalLoadState, syncPendingApprovalsWithOutcome]);

  /**
   * 窗口聚焦、可见性恢复或活动变更触发的审批补拉：
   * 若加入了在途查询且最终由本次调用作为最新代次失败收尾，则接管剩余有界重试，用尽进入 error。
   */
  const refreshApprovalsFromSignal = useCallback((sessionId: string) => {
    void syncPendingApprovalsWithOutcome(sessionId).then((outcome) => {
      if (activeSessionIdRef.current !== sessionId) return;
      if (outcome.applied || outcome.stale || approvalLoadStateRef.current === "ready") return;
      if (!approvalSnapshotRef.current!.canMarkError(sessionId, activeSessionIdRef.current, outcome.request)) return;
      if (approvalResyncSessionRef.current !== sessionId) {
        approvalResyncSessionRef.current = sessionId;
        approvalResyncAttemptRef.current = 0;
      }
      if (approvalResyncAttemptRef.current >= APPROVAL_RESYNC_DELAYS.length) {
        if (approvalSnapshotRef.current!.markLoadError(sessionId, activeSessionIdRef.current, outcome.request)) {
          setApprovalLoadState("error");
        }
        return;
      }
      scheduleApprovalResync(sessionId);
    });
  }, [scheduleApprovalResync, setApprovalLoadState, syncPendingApprovalsWithOutcome]);

  /** “重新检查”入口：推进请求代次并重置重试预算后立即补拉，失败按退避重试至用尽。 */
  const recheckApprovals = useCallback(() => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    approvalSnapshotRef.current!.beginLoad(sessionId, { forceLoading: true });
    setApprovalLoadState("loading");
    scheduleApprovalResync(sessionId, { immediate: true, resetBudget: true });
  }, [scheduleApprovalResync, setApprovalLoadState]);

  /**
   * 首次进入某会话时的审批快照拉取：成功放行；失败进入可“重新检查”的 error 态并安排有界重试。
   * 新建会话、SSE 建连、详情加载共用同一条路径，避免某个入口只查一次后把发送卡死。
   */
  const primeSessionApprovals = useCallback((sessionId: string) => {
    if (activeSessionIdRef.current !== sessionId) return;
    const state = approvalLoadStateRef.current;
    if (state !== "ready" && state !== "error") setApprovalLoadState("loading");
    void syncPendingApprovalsWithOutcome(sessionId).then((outcome) => {
      if (activeSessionIdRef.current !== sessionId) return;
      if (outcome.applied || outcome.stale || approvalLoadStateRef.current === "ready") return;
      if (!approvalSnapshotRef.current!.markLoadError(sessionId, activeSessionIdRef.current, outcome.request)) return;
      setApprovalLoadState("error");
      scheduleApprovalResync(sessionId);
    });
  }, [scheduleApprovalResync, setApprovalLoadState, syncPendingApprovalsWithOutcome]);

  // 翻页只追加已结束的旧记录，不替换正在流式更新的消息、审批和工作面板。
  const loadEarlier = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid || history.before === null || history.loading || loadingSessionMessages) return;
    const request = ++pageRequest.current;
    const current = () => sid === activeSessionIdRef.current && request === pageRequest.current;
    setHistory(old => ({ ...old, loading: true }));
    try {
      const page = await apiClient.historyPage(sid, history.before);
      if (!current()) return;
      updateUsage(sid, page.usage);
      const projected = projectEventsToChatEntries(page.events, harnessesRef.current, page.deferredActivityTurns);
      const entries = approvalLoadStateRef.current === "ready"
        ? reconcileChatEntriesWithActiveApprovals(projected, pendingApprovalsRef.current)
        : projected;
      setHistory(old => ({ before: page.before, loading: false, pages: [entries, ...old.pages] }));
    } catch (err) {
      if (!current()) return;
      setHistory(old => ({ ...old, loading: false }));
      pushToast(err instanceof Error ? err.message : "加载更早的消息失败", "error");
    }
  }, [history.before, history.loading, loadingSessionMessages, pushToast, updateUsage]);

  /**
   * 加载指定会话的历史事件、代码快照、Git Checkpoints、待审批与工作浏览器状态。
   * 返回首屏历史是否加载成功：历史请求失败返回 false，被更新的会话切换取代时不算失败。
   */
  const loadSessionDetail = useCallback(async (sessionId: string, options?: { preserveHistory?: boolean }): Promise<boolean> => {
    const preserveHistory = Boolean(options?.preserveHistory);
    let historyFailed = false;
    let historyLoadedCurrent = false;
    const ticket = sessionLoadEpochRef.current!.begin(sessionId);
    sessionDetailAbortRef.current?.abort();
    const controller = new AbortController();
    sessionDetailAbortRef.current = controller;
    const { signal } = controller;
    const current = () => !signal.aborted
      && activeSessionIdRef.current === sessionId
      && sessionLoadEpochRef.current!.isCurrent(ticket);
    const cached = preserveHistory ? undefined : sessionMessageCacheRef.current!.get(sessionId);

    setLoadingSessionData(true);
    setApprovalLoadState("loading");
    if (!preserveHistory) {
      pageRequest.current++;
      if (cached) {
        setChatEntries(cached.liveEntries);
        setHistory({ ...cached.history, loading: false });
        setLoadingSessionMessages(false);
      } else {
        setChatEntries([]);
        setHistory(initialHistory);
        setLoadingSessionMessages(true);
      }
    } else {
      setLoadingSessionMessages(false);
    }

    const applyMessageSnapshot = (
      snapshot: SessionMessageSnapshot,
      page: Awaited<ReturnType<typeof apiClient.historyPage>>,
      nextHistory: Pick<HistoryState, "before" | "pages"> | null,
      turnSnapshot: SessionTurnSnapshot
    ) => {
      if (!current()) return;
      hydratedSessionIdsRef.current.add(sessionId);
      const events = page.context.concat(page.events);
      const entries = [...snapshot.liveEntries];
      const targetSession = sessionsRef.current.find((s) => s.id === sessionId);
      // 若会话已压缩但历史事件流未记录 session_compacted 事件，兜底补一条摘要条幅
      if (
        targetSession?.summaryText &&
        typeof targetSession.compactedBeforeSeq === "number" &&
        targetSession.compactedBeforeSeq > 0 &&
        !events.some((e) => e.type === "session_compacted")
      ) {
        entries.push({
          id: `compact-session-${targetSession.compactedBeforeSeq}`,
          role: "system",
          type: "session_compacted",
          content: targetSession.summaryText,
          compactedBeforeSeq: targetSession.compactedBeforeSeq,
          contextTokensAfter: targetSession.stats?.lastContextTokens,
          toolCalls: [],
          approvals: [],
          createdAt: targetSession.updatedAt
        });
      }
      if (targetSession?.stats) {
        const statsSnapshot = targetSession.stats;
        setSessionStatsMap((prev) => ({ ...prev, [sessionId]: statsSnapshot }));
      }
      if (targetSession?.activeHarness && targetSession.activeHarness !== "creaone-native"
          && targetSession.activeModel && targetSession.activeModelSource !== "default") {
        const hId = targetSession.activeHarness;
        const mId = targetSession.activeModel;
        setHarnessModelsMap((prev) => ({ ...prev, [hId]: { sessionId, modelId: mId } }));
      }
      if (nextHistory) setHistory({ ...nextHistory, loading: false });
      const runtimeState = sessionTurnRuntimeRef.current!;
      const liveBase = streamBatchRef.current ? streamBatchRef.current.peek(chatEntriesRef.current) : chatEntriesRef.current;
      // 合并前先刷盘尚未应用的流式正文，确保旧历史快照不会覆盖刚到达的实时增量。
      streamBatchRef.current?.flush();
      const previewMerged = reconcileHistoryWithLiveTurnState({
        sessionId,
        currentEntries: liveBase,
        reloadedEntries: entries,
        requestSnapshot: turnSnapshot,
        runtimeState,
        preserveRecentTurns: preserveHistory
      });
      // 用同一会话与轮次代次原子同步消息、运行态与停止态，避免旧历史晚到清空“停止”或复活已结束轮。
      setChatEntries((prev) => {
        const reconciled = reconcileHistoryWithLiveTurnState({
          sessionId,
          currentEntries: prev,
          reloadedEntries: entries,
          requestSnapshot: turnSnapshot,
          runtimeState,
          preserveRecentTurns: preserveHistory
        });
        const withApprovals = approvalLoadStateRef.current === "ready"
          ? reconcileChatEntriesWithActiveApprovals(reconciled.entries, pendingApprovalsRef.current)
          : reconciled.entries;
        // 未落库事件 ID/序号的 SSE 切换与结果可能晚于历史快照生成；保留并与权威历史页合并。
        return mergeHarnessHandoffEntries([
          ...withApprovals,
          ...prev.filter((entry) =>
            entry.harnessSwitch
            && typeof entry.eventSeq !== "number"
            && !reconciled.entries.some((item) => item.id === entry.id)
          )
        ]);
      });
      const previews = extractArtifactPreviewsFromEvents(events);
      setSessionEvents(
        events
          .map(compactSessionEventForState)
          .filter((ev): ev is SessionEventRecord => ev !== null)
          .slice(-MAX_SESSION_EVENTS)
      );
      const tableEvents = events
        .filter(ev => ev.type === "artifact_preview")
        .sort((a, b) => a.seq - b.seq)
        .filter(ev => {
          const p = (ev.payload ?? {}) as Record<string, unknown>;
          const inner = (typeof p.payload === "object" && p.payload !== null ? p.payload : p) as Record<string, unknown>;
          return (p.kind === "table" || p.kind === "review" ? p.kind : inner.kind) === "table";
        });
      setTablePreviewTurnIds(tableEvents.map(ev => typeof ev.payload?.turnId === "string" ? ev.payload.turnId : undefined));
      setTablePreviewEventIds(tableEvents.map(ev => {
        const p = (ev.payload ?? {}) as Record<string, unknown>;
        return typeof p.eventId === "string" ? p.eventId : ev.id;
      }));
      setTablePreviews(previews.tables);
      setReviewChecklists(previews.reviews);
      setStreamingTurnId(previewMerged.streamingTurnId);
      setStoppingTurnId(previewMerged.stoppingTurnId);
      setLoadingSessionMessages(false);
    };

    try {
      if (pendingReview.current) await pendingReview.current.catch(() => null);
      // 已被新的会话加载取代：不算首屏历史失败，后续加载会接管界面。
      if (!current()) return true;

      const historyTask = (async () => {
        try {
          const turnSnapshot = sessionTurnRuntimeRef.current!.snapshot(sessionId);
          const firstPage = await apiClient.historyPage(sessionId, undefined, signal);
          if (!current()) return;
          updateUsage(sessionId, firstPage.usage);
          const firstEntries = projectEventsToChatEntries(firstPage.events, harnessesRef.current, firstPage.deferredActivityTurns);
          if (preserveHistory) {
            applyMessageSnapshot(
              { liveEntries: firstEntries, history: { before: firstPage.before, pages: [] } },
              firstPage,
              null,
              turnSnapshot
            );
            historyLoadedCurrent = current();
            return;
          }
          if (!cached) {
            applyMessageSnapshot(
              { liveEntries: firstEntries, history: { before: firstPage.before, pages: [] } },
              firstPage,
              { before: firstPage.before, pages: [] },
              turnSnapshot
            );
            historyLoadedCurrent = current();
            return;
          }

          const fetched: FetchedHistoryEntries[] = [{
            entries: firstEntries,
            before: firstPage.before
          }];
          let cursor = firstPage.before;
          let pagesFetched = 1;
          let connected = reconcileCachedTimeline(
            cached,
            fetched,
            cursor === null || pagesFetched >= MAX_CACHE_RECONCILE_PAGES,
            sessionId
          );
          while (!connected && cursor !== null && pagesFetched < MAX_CACHE_RECONCILE_PAGES) {
            const olderPage = await apiClient.historyPage(sessionId, cursor, signal);
            if (!current()) return;
            fetched.push({
              entries: projectEventsToChatEntries(olderPage.events, harnessesRef.current, olderPage.deferredActivityTurns),
              before: olderPage.before
            });
            const previousCursor = cursor;
            cursor = olderPage.before;
            pagesFetched += 1;
            connected = reconcileCachedTimeline(
              cached,
              fetched,
              cursor === null || pagesFetched >= MAX_CACHE_RECONCILE_PAGES,
              sessionId
            );
            if (cursor === previousCursor) break;
          }
          const timeline = connected
            ?? reconcileCachedTimeline(cached, fetched, true, sessionId)
            ?? { liveEntries: firstEntries, history: { before: firstPage.before, pages: [] } };
          applyMessageSnapshot(timeline, firstPage, timeline.history, turnSnapshot);
          historyLoadedCurrent = current();
        } catch (err) {
          if (signal.aborted || !current()) return;
          historyFailed = true;
          pushToast(err instanceof Error ? err.message : "加载会话详情失败", "error");
        } finally {
          if (current()) setLoadingSessionMessages(false);
        }
      })();

      const snapshotsTask = apiClient.listSnapshots(sessionId, signal)
        .then((next) => { if (current()) setSnapshots(next); })
        .catch(() => undefined);
      const checkpointsTask = apiClient.listCheckpoints(sessionId, signal)
        .then((next) => { if (current()) setCheckpoints(next); })
        .catch(() => undefined);
      const tasksTask = apiClient.listSessionTasks(sessionId, signal)
        .then((next) => {
          if (!current()) return;
          setSessionTasks(next);
        })
        .catch(() => undefined);
      const workflowsTask = apiClient.listSessionWorkflows(sessionId, signal)
        .then((next) => {
          if (!current()) return;
          const syncMap: Record<string, WorkflowCheckpointSyncState> = {};
          for (const wf of next) syncMap[wf.id] = buildWorkflowCheckpointSyncState(wf);
          workflowCheckpointSyncRef.current = syncMap;
          setSessionWorkflows((prev) => {
            const merged = mergeWorkflowRunLists(prev, next, sessionId);
            sessionWorkflowsRef.current = merged;
            return merged;
          });
        })
        .catch(() => undefined);
      const browserTask = apiClient.getBrowserState(sessionId, signal)
        .then((next) => { if (current()) setBrowserState(next); })
        .catch(() => undefined);
      const desktopTask = apiClient.getDesktopState(sessionId, signal)
        .then((next) => { if (current()) setDesktopState(next); })
        .catch(() => undefined);
      const approvalsTicket = approvalSnapshotRef.current!.beginLoad(sessionId, { forceLoading: true });
      const approvalsTask = syncPendingApprovalsWithOutcome(sessionId);

      const results = await Promise.allSettled([
        historyTask,
        snapshotsTask,
        checkpointsTask,
        tasksTask,
        workflowsTask,
        browserTask,
        desktopTask,
        approvalsTask
      ]);
      if (current()) {
        const approvals = results.at(-1);
        const outcome = approvals?.status === "fulfilled" ? approvals.value : null;
        const approvalsReady = Boolean(outcome?.applied);
        if (approvalsReady) {
          approvalSnapshotRef.current!.markLoadReady(sessionId, outcome?.request ?? approvalsTicket.request);
          setApprovalLoadState("ready");
        } else if (
          !outcome?.stale
          && approvalLoadStateRef.current !== "ready"
          && approvalSnapshotRef.current!.markLoadError(
            sessionId,
            activeSessionIdRef.current,
            outcome?.request ?? approvalsTicket.request
          )
        ) {
          // 首次拉取失败即安排有界退避重试，接口恢复后无需等窗口重新聚焦即可放行发送。
          setApprovalLoadState("error");
          scheduleApprovalResync(sessionId);
        }
      }
    } catch (err) {
      if (current()) {
        const msg = err instanceof Error ? err.message : "加载会话详情失败";
        pushToast(msg, "error");
      }
    } finally {
      if (sessionDetailAbortRef.current === controller) sessionDetailAbortRef.current = null;
      if (current()) {
        setLoadingSessionData(false);
      }
    }
    // 任一次当前会话的历史加载成功都补发就绪：启动时首屏失败后，用户切换或重试成功仍可确认新版本可用。
    if (historyLoadedCurrent) setWorkbenchReady(true);
    return !historyFailed;
  }, [pushToast, scheduleApprovalResync, setApprovalLoadState, syncPendingApprovalsWithOutcome, updateUsage]);

  /** 初始化 / 重连本地 Runtime */
  const connectionRequest = useRef(0);
  const reconnectRuntime = useCallback(
    async (overrideConfig?: RuntimeConfig | null) => {
      const request = ++connectionRequest.current;
      setRuntimeStatus("connecting");
      setWorkbenchReady(false);
      setRuntimeError(null);
      try {
        if (overrideConfig !== undefined) {
          saveDevRuntimeConfig(overrideConfig);
        }
        const cfg = overrideConfig ?? (await resolveRuntimeConfig());
        if (request !== connectionRequest.current) return;
        apiClient.setConfig(cfg);
        setRuntimeBaseUrl(apiClient.getBaseUrl());

        const healthData = await apiClient.getHealth();
        if (request !== connectionRequest.current) return;
        setHealth(healthData);

        const [wsList, sessList] = await Promise.all([
          apiClient.listWorkspaces(),
          apiClient.listSessions()
        ]);
        if (request !== connectionRequest.current) return;
        workspaceListRevisionRef.current++;
        workspaceConfirmedOrderRef.current = wsList;
        setWorkspaces(wsList);
        sessionListRevision.current++;
        setSessions(sessList);
        mergeSessionsStats(sessList);
        pruneAllDrafts(new Set(sessList.map((s) => s.id)));
        // 主动切换 Runtime 会建立全新订阅，当前流式文本由新订阅重放。
        resetActiveSessionData();
        setRuntimeStatus("online");

        // 仅从普通项目或当前个人助手话题恢复。
        const traySnapshot = readTraySnapshot();
        const restoreId = traySnapshot?.activeSessionId;
        const restoredSession = restoreId ? sessList.find(session => session.id === restoreId) : undefined;
        const restoredWorkspace = traySnapshot?.activeWorkspaceId
          ? wsList.find((workspace) => workspace.id === traySnapshot.activeWorkspaceId)
          : undefined;
        // 托盘目标只消费一次，保留给 ChatStage 的滚动位置不能覆盖下一次冷启动的选择。
        if (traySnapshot) {
          if (restoredSession && traySnapshot.scroll?.sessionId === restoredSession.id) {
            patchTraySnapshot({ activeSessionId: undefined, activeWorkspaceId: undefined });
          } else clearTraySnapshot();
        }
        const firstSession = restoredSession
          ?? (restoredWorkspace
            ? sessList.find(session => !session.assistantTopicKind && session.workspaceId === restoredWorkspace.id)
            : sessList.find(session => session.assistantTopicKind === "home")
              ?? sessList.find(session => !session.assistantTopicKind))
          ?? null;
        const targetWorkspaceId = firstSession?.workspaceId ?? restoredWorkspace?.id ?? wsList[0]?.id ?? null;
        setActiveWorkspaceId(targetWorkspaceId);

        let firstHistoryLoaded = true;
        if (firstSession) {
          switchActiveSessionId(firstSession.id);
          setActiveScene(firstSession.scene);
          setActivePermissionMode(normalizePermissionMode(firstSession.permissionMode));
          setRightTab(resolveSceneMeta(firstSession.scene, scenesRef.current).defaultRightTab);
          firstHistoryLoaded = await loadSessionDetail(firstSession.id);
        } else {
          switchActiveSessionId(null);
          const ws = wsList.find((w) => w.id === targetWorkspaceId);
          const defaultScene: SceneType = ws?.kind === "personal" ? "office" : "coding";
          setActiveScene(defaultScene);
          setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
          setRightTab(resolveSceneMeta(defaultScene, scenesRef.current).defaultRightTab);
        }

        if (request !== connectionRequest.current) return;
        await loadGlobalConfigs(targetWorkspaceId);
        if (request !== connectionRequest.current) return;
        // 空工作区直接放行；有会话时必须等当前会话历史真正加载成功，失败则不回执更新就绪。
        if (firstHistoryLoaded) setWorkbenchReady(true);
      } catch (err) {
        if (request !== connectionRequest.current) return;
        const msg = err instanceof Error ? err.message : "无法连接到本地 Runtime";
        setRuntimeStatus("offline");
        setRuntimeError(msg);
      }
    },
    [loadGlobalConfigs, loadSessionDetail, mergeSessionsStats, pruneAllDrafts, pushToast, resetActiveSessionData, switchActiveSessionId]
  );

  /** 启动时自动连接本地 Runtime */
  useEffect(() => {
    void reconnectRuntime();
  }, [reconnectRuntime]);

  /**
   * macOS 应用内更新的就绪回执：只有本地 Runtime 在线、首屏会话与全局配置加载完成
   * 且 React 已渲染出可用工作台后才通知主进程，替换脚本据此清理旧版备份；
   * 页面能打开但工作台启动失败时不会回执，脚本超时后回滚旧版本。
   */
  useEffect(() => {
    if (runtimeStatus !== "online" || !workbenchReady) return;
    if (updateReadyAcknowledgedRef.current) return;
    updateReadyAcknowledgedRef.current = true;
    void window.creaoneHost?.acknowledgeUpdateReady?.().catch(() => undefined);
  }, [runtimeStatus, workbenchReady]);

  /** 增量只进入 3 秒有界窗口，按字符/tokenizer 估算；服务端精确统计到达后立即停用。 */
  const bumpLocalStreamRate = useCallback((sessionId: string, delta: string) => {
    if (!delta || streamHasServerMetricsRef.current) return;
    const now = Date.now();
    if (streamFirstDeltaAtRef.current === null) {
      streamFirstDeltaAtRef.current = now;
    }
    const samples = streamSamplesRef.current;
    samples.push({ at: now, weight: tokenWeight(delta) });
    while (samples.length > 256 || (samples.length > 1 && samples[0].at < now - 3000)) {
      samples.shift();
    }
    if (now - (streamFirstDeltaAtRef.current ?? now) < 250 || now - streamLastEstimateAtRef.current < 280) return;
    streamLastEstimateAtRef.current = now;
    const first = samples[0]?.at ?? now;
    const last = samples[samples.length - 1]?.at ?? now;
    const weight = samples.reduce((sum, sample) => sum + sample.weight, 0);
    const estimatedRate = Math.max(0.1, weight / (Math.max(250, last - first) / 1000));
    setLocalStreamRate(sessionId, estimatedRate);
  }, []);

  /** 订阅当前活跃会话的 SSE 实时事件流 */
  useEffect(() => {
    if (runtimeStatus !== "online" || !activeSessionId) return;
    const sid = activeSessionId;
    let replayGap = false;
    // 流式增量攒到窗口结束再一次性写入；非增量事件派发前先应用攒下的增量（见 beforeEvent），
    // 回合结束等处理看到的仍是完整内容，顺序与逐个应用增量时一致。
    const streamBatch = createStreamBatcher({
      intervalMs: STREAM_FLUSH_INTERVAL_MS,
      schedule: (callback) => window.setTimeout(callback, STREAM_FLUSH_INTERVAL_MS),
      cancel: (handle) => window.clearTimeout(handle as number),
      apply: (batches) => {
        if (activeSessionIdRef.current !== sid) return;
        chatEntriesRef.append(batches);
      },
    });
    streamBatchRef.current = streamBatch;

    let connected = false;
    let harnessUpdateTimer: number | null = null;
    const unsubscribe = apiClient.subscribeSessionStream(sid, {
      onAssistantMessage: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setChatEntries((prev) => {
          if (prev.some((e) => e.id === p.id)) return prev;
          const hasMeta = Boolean(p.watchId || p.taskId || p.runId || p.evidence != null);
          return [
            ...prev,
            {
              id: p.id,
              role: "assistant",
              content: p.content,
              createdAt: p.createdAt,
              messageEventId: p.id,
              ...(hasMeta ? {
                assistantMeta: {
                  watchId: p.watchId ?? null,
                  taskId: p.taskId ?? null,
                  runId: p.runId ?? null,
                  workspaceId: p.workspaceId ?? null,
                  evidence: p.evidence ?? null,
                },
              } : {}),
              toolCalls: [],
              approvals: [],
              isStreaming: false,
            },
          ];
        });
      },
      onAssistantUpdated: () => {
        // P1-04：全局轻量元数据事件不再触发当前会话整页重载，避免打断流式回复或波及普通项目会话。
      },
      onOpen: () => {
        if (activeSessionIdRef.current !== sid) return;
        void refreshQueue(sid);
        void refreshTurnInput(sid);
        // REST 详情与 SSE 建连之间可能恰好产生审批；建连后立即以服务端挂起集合补齐，
        // 失败也会走同一套退避重试（新建会话没有详情加载，靠这里兜底）。
        primeSessionApprovals(sid);
        if (connected) void loadUsage(sid);
        connected = true;
      },
      onTaskUsage: (row) => {
        if (activeSessionIdRef.current !== sid) return;
        updateUsage(sid, [row]);
      },
      onQueueChanged: () => {
        if (activeSessionIdRef.current !== sid) return;
        void refreshQueue(sid);
      },
      onTurnInputCapabilitiesChanged: () => {
        if (activeSessionIdRef.current !== sid) return;
        void refreshTurnInput(sid);
      },
      onTurnInputChanged: () => {
        if (activeSessionIdRef.current !== sid) return;
        void refreshTurnInput(sid);
      },
      beforeEvent: () => {
        if (activeSessionIdRef.current !== sid) return;
        streamBatch.flush();
      },
      onHeartbeat: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        if (!p.replayGap) return;
        // 缓冲区无法补齐时重新读取落库事件，回合结束后再补齐未落库的增量。
        replayGap = true;
        void loadSessionDetail(sid, { preserveHistory: true });
      },
      onUserMessage: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        if (p.turnId) sessionTurnRuntimeRef.current!.noteTurnActivity(sid, p.turnId);
        const normalizedAttachments = normalizeEventAttachments(p.attachments, p.attachedFiles);
        setChatEntries((prev) => {
          // 按 turnId 去重，避免乐观消息与 SSE user_message 重复出现
          const byTurnIdx = prev.findIndex(
            (e) => e.role === "user" && e.turnId && e.turnId === p.turnId
          );
          if (byTurnIdx >= 0) {
            return prev.map((e, idx) =>
              idx === byTurnIdx
                ? {
                    ...e,
                    content: p.content || e.content,
                    ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
                    ...(p.attachedFiles ? { attachedFiles: p.attachedFiles } : {}),
                    ...(p.replyTo ? { replyTo: p.replyTo } : {}),
                    ...(p.skillIds?.length ? { skillIds: p.skillIds } : {})
                  }
                : e
            );
          }
          // 若存在尚未写入 turnId 的乐观用户消息，则就地升级绑定 turnId
          const optimisticIdx = [...prev]
            .reverse()
            .findIndex(
              (e) =>
                e.role === "user" &&
                !e.turnId &&
                e.id.startsWith("user-opt-") &&
                e.content === p.content
            );
          if (optimisticIdx >= 0) {
            const realIdx = prev.length - 1 - optimisticIdx;
            return prev.map((e, idx) =>
              idx === realIdx
                ? {
                    ...e,
                    turnId: p.turnId,
                    ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
                    ...(p.attachedFiles ? { attachedFiles: p.attachedFiles } : {}),
                    ...(p.replyTo ? { replyTo: p.replyTo } : {}),
                    ...(p.skillIds?.length ? { skillIds: p.skillIds } : {})
                  }
                : e
            );
          }
          return [
            ...prev,
            {
              id: `user-${p.turnId}`,
              role: "user",
              turnId: p.turnId,
              content: p.content,
              ...(normalizedAttachments ? { attachments: normalizedAttachments } : {}),
              attachedFiles: p.attachedFiles,
              ...(p.replyTo ? { replyTo: p.replyTo } : {}),
              ...(p.skillIds?.length ? { skillIds: p.skillIds } : {}),
              toolCalls: [],
              approvals: [],
              createdAt: new Date().toISOString()
            }
          ];
        });
      },
      onSkillUnavailable: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        if (skillUnavailableNoticeKeysRef.current.size >= 512) {
          skillUnavailableNoticeKeysRef.current.clear();
        }
        const firstNotice = p.skills.filter((skill) => {
          const key = `${p.sessionId}:${p.turnId}:${skill.id}:${skill.reason}`;
          if (skillUnavailableNoticeKeysRef.current.has(key)) return false;
          skillUnavailableNoticeKeysRef.current.add(key);
          return true;
        });
        if (firstNotice.length > 0) {
          pushToast(formatSkillUnavailableMessage(firstNotice), "info");
        }
      },
      onSkillsLoaded: (p) => {
        if (activeSessionIdRef.current !== p.sessionId || !p.skills.length) return;
        setChatEntries((prev) => {
          const exists = prev.some((e) => e.turnId === p.turnId && e.role === "assistant");
          if (exists) {
            return prev.map((e) =>
              e.turnId === p.turnId && e.role === "assistant"
                ? { ...e, loadedSkills: mergeLoadedSkills(e.loadedSkills, p.skills) }
                : e
            );
          }
          return [
            ...prev,
            {
              id: `assistant-${p.turnId}`,
              role: "assistant",
              turnId: p.turnId,
              content: "",
              loadedSkills: mergeLoadedSkills(undefined, p.skills),
              toolCalls: [],
              approvals: [],
              isStreaming: true,
              createdAt: new Date().toISOString()
            }
          ];
        });
      },
      onTurnInstruction: ({ sessionId, turnId, id, content }) => {
        if (activeSessionIdRef.current !== sessionId) return;
        appendTurnInstruction(turnId, id, content);
      },
      onContextStatus: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setContextStatusMap((prev) => applyContextStatus(prev, p));
      },
      onTurnStarted: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        // 终态优先：已结束轮次忽略迟到的 turn_started，不能清掉当前轮实时遥测。
        if (!sessionTurnRuntimeRef.current!.markTurnStarted(sid, p.turnId)) return;
        markSessionTurnWaiting(p.sessionId);
        // 新轮次启动时清除上一轮残留的 turnCostSummary，避免尚无 usage 或提前报错时误显上轮金额。
        setSessionStatsMap((prev) => {
          const current = prev[p.sessionId];
          if (!current || !current.turnCostSummary) return prev;
          return { ...prev, [p.sessionId]: clearTurnCostFromStats(current) };
        });
        streamFirstDeltaAtRef.current = null;
        // 新一轮开始后，上一轮的衔接结论不再代表当前上下文。
        setContextStatusMap((prev) => clearContextStatus(prev, p.sessionId));
        streamSamplesRef.current = [];
        streamLastEstimateAtRef.current = 0;
        streamHasServerMetricsRef.current = false;
        setStreamingTurnId(p.turnId);
        // 新轮次开始后，旧轮次「主 Agent 提前退出、待汇总」的标记随之失效。
        if (chatEntriesRef.current.some((e) => e.awaitingWorkers)) {
          setChatEntries((prev) => prev.map((e) => (e.awaitingWorkers ? { ...e, awaitingWorkers: false } : e)));
        }
        const started = new Date().toISOString();
        const turnHarness = p.harnessId ? normalizeHarnessId(p.harnessId) : undefined;
        setChatEntries((prev) => {
          if (prev.some((e) => e.turnId === p.turnId && e.role === "assistant")) {
            return prev.map((e) =>
              e.turnId === p.turnId && e.role === "assistant"
                ? {
                    ...e,
                    createdAt: e.createdAt ?? started,
                    isStreaming: true,
                    modelId: p.modelId,
                    scene: p.scene,
                    ...(turnHarness ? { harnessId: turnHarness } : {})
                  }
                : e
            );
          }
          return [
            ...prev,
            {
              id: `turn-${p.turnId}`,
              role: "assistant",
              turnId: p.turnId,
              createdAt: started,
              content: "",
              modelId: p.modelId,
              ...(turnHarness ? { harnessId: turnHarness } : {}),
              scene: p.scene,
              toolCalls: [],
              subagents: [],
              approvals: [],
              isStreaming: true
            }
          ];
        });
      },
      onHarnessResumeFallback: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        const entry = harnessResumeFallbackEntry(
          p.turnId,
          new Date().toISOString(),
          p.reason,
          p.message
        );
        setChatEntries((prev) => {
          if (prev.some((item) => item.id === entry.id)) return prev;
          const turnIndex = prev.findIndex((item) => item.role === "assistant" && item.turnId === p.turnId);
          if (turnIndex < 0) return [...prev, entry];
          return [...prev.slice(0, turnIndex), entry, ...prev.slice(turnIndex)];
        });
      },
      onHarnessSwitched: (p) => {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === p.sessionId
              ? {
                  ...s,
                  activeHarness: p.toHarness,
                  ...(p.modelId ? { activeModel: p.modelId } : {}),
                  ...(p.providerId !== undefined ? { activeProvider: p.providerId || undefined } : {})
                }
              : s
          )
        );
        if (activeSessionIdRef.current === p.sessionId) {
          setDraftHarnessId(p.toHarness);
          if (p.toHarness !== "creaone-native" && p.modelId) {
            setHarnessModelsMap((prev) => ({
              ...prev,
              [p.toHarness]: { sessionId: p.sessionId, modelId: p.modelId! }
            }));
          }
          const toLabel = resolveHarnessDisplayMeta(p.toHarness, harnessesRef.current).shortLabel;
          const receiverChanged = p.receiverChanged === true;
          const handoffId = typeof p.handoffId === "string" && p.handoffId.trim()
            ? p.handoffId.trim()
            : undefined;
          setChatEntries((prev) => {
            const duplicate = prev.some((entry, index) => {
              const info = entry.harnessSwitch;
              if (!info || info.resultOnly) return false;
              if (handoffId) return info.handoffId === handoffId;
              if (index !== prev.length - 1) return false;
              return info.fromHarness === p.fromHarness
                && info.toHarness === p.toHarness
                && info.handoffMode === p.handoffMode
                && info.modelId === p.modelId
                && Boolean(info.receiverChanged) === receiverChanged;
            });
            if (duplicate) {
              return prev.some((entry) => entry.harnessSwitch?.resultOnly)
                ? mergeHarnessHandoffEntries(prev)
                : prev;
            }
            return mergeHarnessHandoffEntries([
              ...prev,
              {
                id: handoffId
                  ? `harness-switch-${handoffId}`
                  : `harness-switch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                role: "system",
                type: "harness_switched",
                content: receiverChanged
                  ? `「${toLabel}」的接收方身份已变化，下一条消息将重新交接`
                  : `已选择「${toLabel}」`,
                harnessSwitch: {
                  ...(handoffId ? { handoffId } : {}),
                  fromHarness: p.fromHarness,
                  toHarness: p.toHarness,
                  modelId: p.modelId,
                  ...(typeof p.providerId === "string" && p.providerId.trim()
                    ? { providerId: p.providerId.trim() } : {}),
                  handoffMode: p.handoffMode,
                  ...(receiverChanged ? { receiverChanged: true } : {})
                },
                toolCalls: [],
                approvals: [],
                createdAt: new Date().toISOString()
              }
            ]);
          });
        }
      },
      onHarnessHandoffResult: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        const createdAt = new Date().toISOString();
        setChatEntries((prev) => mergeHarnessHandoffEntries(
          applyHarnessHandoffResult(prev, p, { createdAt })
        ));
      },
      onCheckpointCreated: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionEvents((prev) => {
          const nextSeq = prev.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
          return appendCompactSessionEvent(prev, {
            id: `sse-cp-${p.checkpoint.id}-${nextSeq}`,
            sessionId: p.sessionId,
            seq: nextSeq,
            role: "tool",
            type: "checkpoint_created",
            payload: p as unknown as Record<string, unknown>,
            createdAt: p.checkpoint.createdAt || new Date().toISOString()
          });
        });
        setCheckpoints((prev) => {
          const idx = prev.findIndex((c) => c.id === p.checkpoint.id);
          if (idx >= 0) {
            return prev.map((c) => (c.id === p.checkpoint.id ? p.checkpoint : c));
          }
          return [p.checkpoint, ...prev];
        });
        setRightTab(tab => tab === "files" ? tab : "diff");
        void apiClient
          .listCheckpoints(sid)
          .then((list) => {
            if (activeSessionIdRef.current === sid) setCheckpoints(list);
          })
          .catch(() => {});
      },
      onTextDelta: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        bumpLocalStreamRate(sid, p.delta);
        streamBatch.push(p.turnId, "text", p.delta);
      },
      onReasoningDelta: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        bumpLocalStreamRate(sid, p.delta);
        streamBatch.push(p.turnId, "reasoning", p.delta);
      },
      onToolCall: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        setChatEntries((prev) => {
          const base = prev.some((e) => e.turnId === p.turnId && e.role === "assistant")
            ? prev
            : [...prev, {
                id: `turn-${p.turnId}`, role: "assistant" as const, turnId: p.turnId, content: "",
                toolCalls: [], subagents: [], approvals: [], isStreaming: true
              }];
          return base.map((e) => {
            if (e.turnId !== p.turnId || e.role !== "assistant") return e;
            if (e.toolCalls.some((t) => t.callId === p.callId)) return e;
            return {
              ...e,
              isStreaming: true,
              activity: [...(e.activity ?? []), activityPoint(e, p.callId, false, p, "live")],
              toolCalls: [
                ...e.toolCalls,
                {
                  callId: p.callId,
                  toolName: p.toolName,
                  args: { ...p.args },
                  argsRef: p.argsRef,
                  riskLevel: p.riskLevel,
                  ...(p.mcp ? { mcp: p.mcp } : {}),
                  status: "running" as const
                }
              ]
            };
          });
        });
      },
      onToolResult: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        const toolResultPayload = p as unknown as Record<string, unknown>;
        if (
          p.toolName === "run_project_action" ||
          (Boolean(p.ok) && DELIVERY_EDIT_TOOLS.has(p.toolName))
        ) {
          setSessionEvents((prev) => {
            const nextSeq = (prev.reduce((max, item) => Math.max(max, item.seq), 0)) + 1;
            return appendCompactSessionEvent(prev, {
              id: `sse-tr-${p.callId}-${nextSeq}`,
              sessionId: p.sessionId,
              seq: nextSeq,
              role: "tool",
              type: "tool_result",
              payload: toolResultPayload,
              createdAt: new Date().toISOString()
            });
          });
        }
        if (p.toolName === "mcp_upsert" && p.ok) {
          void apiClient
            .listMcpServers()
            .then((list) => setMcpServers(list))
            .catch(() => {});
        }
        setChatEntries((prev) => {
          const base = prev.some((e) => e.turnId === p.turnId && e.role === "assistant")
            ? prev
            : [...prev, {
                id: `turn-${p.turnId}`, role: "assistant" as const, turnId: p.turnId, content: "",
                toolCalls: [], subagents: [], approvals: [], isStreaming: true
              }];
          return base.map((e) => {
            if (e.turnId !== p.turnId || e.role !== "assistant") return e;
            const found = e.toolCalls.some((t) => t.callId === p.callId);
            const nextCalls = found
              ? e.toolCalls.map((t) =>
                  t.callId === p.callId
                    ? {
                        ...t,
                        status: p.ok ? ("done" as const) : ("error" as const),
                        ok: p.ok,
                        summary: p.summary,
                        output: p.output,
                        outputRef: p.outputRef,
                        execution: p.execution,
                        durationMs: p.durationMs,
                        ...(p.mcp && !t.mcp ? { mcp: p.mcp } : {})
                      }
                    : t
                )
              : [
                  ...e.toolCalls,
                  {
                    callId: p.callId,
                    toolName: p.toolName,
                    args: {},
                    riskLevel: "L1" as const,
                    status: p.ok ? ("done" as const) : ("error" as const),
                    ok: p.ok,
                    summary: p.summary,
                    output: p.output,
                    outputRef: p.outputRef,
                    execution: p.execution,
                    durationMs: p.durationMs,
                    ...(p.mcp ? { mcp: p.mcp } : {})
                  }
                ];
            return { ...e, toolCalls: nextCalls, activity: [...(e.activity ?? []), activityPoint(e, p.callId, true, p, "live")] };
          });
        });
      },
      onApprovalRequired: (p) => {
        if (p.sessionId && activeSessionIdRef.current !== p.sessionId) return;
        markPendingApprovalsChanged();
        // 无条件写入全局会话级待审批队列（不依赖 chatEntries 是否存在同 turnId 条目，确保编排流水线 Worker 审批可见）
        setPendingApprovals((prev) => upsertPendingApproval(prev, { ...p, allowSession: p.allowSession ?? false }));
        setChatEntries((prev) =>
          prev.map((e) => {
            if (e.turnId !== p.turnId || e.role !== "assistant") return e;
            if (e.approvals.some((a) => a.approvalId === p.approvalId)) return e;
            return {
              ...e,
              approvals: [
                ...e.approvals,
                {
                  approvalId: p.approvalId,
                  callId: p.callId,
                  toolName: p.toolName,
                  riskLevel: p.riskLevel,
                  title: p.title,
                  detail: p.detail,
                  commandOrPath: p.commandOrPath,
                  budget: p.budget,
                  guardrailReason: p.guardrailReason,
                  allowSession: p.allowSession,
                  sessionGrantLabel: p.sessionGrantLabel,
                  status: "pending"
                }
              ]
            };
          })
        );
      },
      onApprovalResolved: (p) => {
        if (p.sessionId && activeSessionIdRef.current !== p.sessionId) return;
        markPendingApprovalsChanged();
        setPendingApprovals((prev) => removePendingApproval(prev, p.approvalId));
        uncertainApprovalIdsRef.current.delete(p.approvalId);
        markApprovalResolving(p.approvalId, false);
        setChatEntries((prev) =>
          reconcileChatEntryApprovalStatus(prev, p.approvalId, {
            status: p.decision,
            resolutionReason: p.reason,
            submitting: false,
            expired: false
          })
        );
      },
      onSnapshotCreated: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        setSessionEvents((prev) => {
          const nextSeq = (prev.reduce((max, item) => Math.max(max, item.seq), 0)) + 1;
          return appendCompactSessionEvent(prev, {
            id: `sse-snap-${p.snapshot.id}-${nextSeq}`,
            sessionId: p.sessionId,
            seq: nextSeq,
            role: "tool",
            type: "snapshot_created",
            payload: p as unknown as Record<string, unknown>,
            createdAt: new Date().toISOString()
          });
        });
        // 乐观插入并拉取最新快照表保证完整哈希与状态
        setSnapshots((prev) => {
          if (prev.some((s) => s.id === p.snapshot.id)) return prev;
          return [
            {
              id: p.snapshot.id,
              turnId: p.turnId,
              filePath: p.snapshot.filePath,
              isNew: p.snapshot.isNew,
              beforeHash: "",
              afterHash: "",
              additions: p.snapshot.additions,
              deletions: p.snapshot.deletions,
              diffText: p.snapshot.diffText,
              reverted: false,
              createdAt: new Date().toISOString()
            },
            ...prev
          ];
        });
        // 生成 Office 文件时保留清单或表格，用户可直接查看导出路径。
        setRightTab((tab) => tab === "review" || tab === "table" || tab === "files" ? tab : "diff");
        void apiClient
          .listSnapshots(sid)
          .then((list) => {
            if (activeSessionIdRef.current === sid) setSnapshots(list);
          })
          .catch(() => {});
      },
      onSessionTitleUpdated: (p) => {
        setSessions((prev) =>
          prev.map((s) => (s.id === p.sessionId ? { ...s, title: p.title } : s))
        );
      },
      onHarnessesUpdated: () => {
        if (harnessUpdateTimer !== null) return;
        harnessUpdateTimer = window.setTimeout(() => {
          harnessUpdateTimer = null;
          void syncHarnessListRef.current();
        }, 150);
      },
      onTurnMetrics: (p) => {
        if (p.stats.throughput?.model?.tokensPerSec !== undefined) {
          streamHasServerMetricsRef.current = true;
        }
        // 只通知遥测订阅者；会话列表与整页对话保持原引用，不随 300ms 指标刷新重渲染。
        // 若本轮费用暂估发生存在性或金额变化，强制立即发布，避免快速请求被节流吞掉。
        const prevTurnCost = getSessionTelemetry(p.sessionId)?.stats?.turnCostSummary;
        const turnCostChanged = JSON.stringify(prevTurnCost) !== JSON.stringify(p.stats.turnCostSummary);
        setSessionTelemetry(p.sessionId, p.stats.throughput, {
          stats: p.stats,
          ...(turnCostChanged ? { force: true } : {}),
        });
        if (p.stats.contextWindowSource === "discovered" && p.stats.contextWindow > 0 && p.stats.windowModelId) {
          const session = sessionsRef.current.find(item => item.id === p.sessionId);
          const harnessId = session?.activeHarness;
          if (harnessId && harnessId !== "creaone-native") {
            setHarnesses(prev => {
              const index = prev.findIndex(harness => harness.id === harnessId);
              if (index < 0) return prev;
              const models = withReportedModelContextWindow(
                prev[index].models,
                p.stats.windowModelId!,
                p.stats.contextWindow
              );
              const unchanged = models.length === prev[index].models.length &&
                models.every((model, modelIndex) => {
                  const before = prev[index].models[modelIndex];
                  return before && before.id === model.id && before.label === model.label &&
                    before.contextWindow === model.contextWindow;
                });
              if (unchanged) return prev;
              const next = [...prev];
              next[index] = { ...prev[index], models };
              return next;
            });
          }
        }
      },
      onSessionCompacted: (p) => {
        setSessionStatsMap((prev) => ({
          ...prev,
          [p.sessionId]: p.stats
        }));
        setSessions((prev) =>
          prev.map((s) =>
            s.id === p.sessionId
              ? {
                  ...s,
                  summaryText: p.summaryText,
                  compactedBeforeSeq: p.compactedBeforeSeq,
                  stats: p.stats
                }
              : s
          )
        );
        if (activeSessionIdRef.current === p.sessionId) {
          setChatEntries((prev) => {
            if (
              prev.some(
                (e) =>
                  e.type === "session_compacted" &&
                  e.compactedBeforeSeq === p.compactedBeforeSeq
              )
            ) {
              return prev;
            }
            return [
              ...prev,
              {
                id: `compact-sse-${p.compactedBeforeSeq}-${Date.now()}`,
                role: "system",
                type: "session_compacted",
                content: p.summaryText,
                compactedBeforeSeq: p.compactedBeforeSeq,
                contextTokensAfter: p.stats.lastContextTokens,
                compactAuto: Boolean(p.auto),
                toolCalls: [],
                approvals: [],
                createdAt: new Date().toISOString()
              }
            ];
          });
        }
      },
      onArtifactPreview: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        if (p.kind === "table") {
          const normalized = normalizeTablePreviewPayload(p.payload as unknown as Record<string, unknown>);
          setTablePreviews((prev) => [...prev, normalized]);
          setTablePreviewTurnIds((prev) => [...prev, p.turnId]);
          setTablePreviewEventIds((prev) => [...prev, p.eventId ?? undefined]);
          setRightTab(tab => tab === "files" ? tab : "table");
          pushToast(`已生成表格预览「${normalized.title}」`);
        } else if (p.kind === "review") {
          const normalized = normalizeReviewChecklistPayload(
            p.payload as unknown as Record<string, unknown>,
            `rev-${p.eventId}`
          );
          const checklistId = p.eventId;
          if (!checklistId) {
            void loadSessionDetail(p.sessionId);
            return;
          }
          setReviewChecklists((prev) => prev.some((list) => list.checklistId === checklistId)
            ? prev : [...prev, { ...normalized, checklistId }]);
          setRightTab(tab => tab === "files" ? tab : "review");
          pushToast(`已生成评审清单「${normalized.title}」`);
        }
      },
      onSubagentStarted: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        setChatEntries((prev) => {
          const exists = prev.some((e) => e.turnId === p.turnId && e.role === "assistant");
          const item = {
            subagentId: p.subagentId,
            role: p.role,
            task: p.task,
            status: "running" as const
          };
          if (!exists) {
            return [
              ...prev,
              {
                id: `turn-${p.turnId}`,
                role: "assistant",
                turnId: p.turnId,
                content: "",
                toolCalls: [],
                subagents: [{ ...item, precedingTools: 0 }],
                approvals: [],
                isStreaming: true
              }
            ];
          }
          return prev.map((e) => {
            if (e.turnId !== p.turnId || e.role !== "assistant") return e;
            const current = e.subagents ?? [];
            if (current.some((s) => s.subagentId === p.subagentId)) return e;
            return { ...e, subagents: [...current, { ...item, precedingTools: e.toolCalls.length }] };
          });
        });
      },
      onSubagentCompleted: (p) => {
        if (activeSessionIdRef.current !== sid) return;
        const status = resolveSubagentStatus(p);
        const incomplete = p.incomplete === true || status === "partial";
        const incompleteReason = typeof p.incompleteReason === "string" && p.incompleteReason ? p.incompleteReason : undefined;
        const summaryTruncated = p.summaryTruncated === true;
        const result = typeof p.result === "string" && p.result ? p.result : undefined;
        setChatEntries((prev) =>
          prev.map((e) => {
            if (e.turnId !== p.turnId || e.role !== "assistant") return e;
            const current = e.subagents ?? [];
            const found = current.some((s) => s.subagentId === p.subagentId);
            const nextSubs = found
              ? current.map((s) =>
                  s.subagentId === p.subagentId
                    ? {
                        ...s,
                        status,
                        ok: p.ok,
                        summary: p.summary,
                        durationMs: p.durationMs,
                        incomplete: incomplete || undefined,
                        incompleteReason,
                        summaryTruncated: summaryTruncated || undefined,
                        result
                      }
                    : s
                )
              : [
                  ...current,
                  {
                    subagentId: p.subagentId,
                    precedingTools: e.toolCalls.length,
                    role: p.role,
                    task: "",
                    status,
                    ok: p.ok,
                    summary: p.summary,
                    durationMs: p.durationMs,
                    ...(incomplete ? { incomplete: true } : {}),
                    ...(incompleteReason ? { incompleteReason } : {}),
                    ...(summaryTruncated ? { summaryTruncated: true } : {}),
                    ...(result ? { result } : {})
                  }
                ];
            return { ...e, subagents: nextSubs };
          })
        );
      },
      onTurnCompleted: (p) => {
        const endedAt = terminalEndedAt(p.createdAt);
        sessionTurnRuntimeRef.current!.markTurnEnded(sid, p.turnId);
        // 主 Agent 提前退出而 Worker 仍在后台运行：提示与计数取自服务端，不按前端推测显示。
        const awaitingWorkers = p.awaitingWorkers === true;
        const unfinished = p.unfinishedTaskCount ?? 0;
        if (awaitingWorkers && unfinished > 0) {
          pushToast(`主 Agent 已结束，${unfinished} 个子 Agent 仍在后台运行`, "info");
        }
        if (activeSessionIdRef.current !== sid) return;
        setStreamingTurnId((cur) => (cur === p.turnId ? null : cur));
        setStoppingTurnId((cur) => (cur === p.turnId ? null : cur));
        if (p.stats) {
          if (p.stats.throughput?.model?.tokensPerSec !== undefined) {
            streamHasServerMetricsRef.current = true;
          }
          clearLocalStreamRate(p.sessionId);
          setSessionStatsMap((prev) => ({
            ...prev,
            [p.sessionId]: p.stats!
          }));
        }
        markPendingApprovalsChanged();
        // 后台 Worker 的审批在服务端仍然挂起：保留给用户确认，其余审批随轮次结束收敛；其他轮次的审批不动。
        setPendingApprovals((prev) => settleEndedTurnPendingApprovals(prev, p.turnId, awaitingWorkers));
        setChatEntries((prev) =>
          prev.map((e) =>
            e.turnId === p.turnId && e.role === "assistant"
              ? settleEndedTurnTraces(settleEndedTurnApprovals({
                ...e,
                isStreaming: false,
                ...(endedAt ? { endedAt } : {}),
                finishReason: p.finishReason,
                ...(p.stepLimitReached ? { stepLimitReached: true } : {}),
                ...(awaitingWorkers ? { awaitingWorkers: true } : {})
              }, awaitingWorkers ? isWorkerApproval : undefined))
              : e
          )
        );
        // 请求在新会话并入前发出时，旧快照不能覆盖刚激活的会话。
        const revision = ++sessionListRevision.current;
        void apiClient
          .listSessions()
          .then((list) => {
            if (revision !== sessionListRevision.current) return;
            setSessions(list);
            mergeSessionsStats(list);
          })
          .catch(() => {});
        void apiClient
          .listSnapshots(sid)
          .then((list) => {
            if (activeSessionIdRef.current === sid) setSnapshots(list);
          })
          .catch(() => {});
        void apiClient
          .listCheckpoints(sid)
          .then((list) => {
            if (activeSessionIdRef.current === sid) setCheckpoints(list);
          })
          .catch(() => {});
        void apiClient
          .listSessionTasks(sid)
          .then((list) => {
            if (activeSessionIdRef.current === sid) setSessionTasks(list);
          })
          .catch(() => {});
        // 兜底：若该回合的助手气泡始终为空（流式事件丢失/竞态），完成后重载一次事件把已持久化的输出补显出来。
        const endedEntry = streamBatch.peek(chatEntriesRef.current).find((e) => e.turnId === p.turnId && e.role === "assistant");
        if (replayGap || !endedEntry || ((endedEntry.content?.trim() ?? "") === "" && (endedEntry.toolCalls?.length ?? 0) === 0)) {
          replayGap = false;
          void loadSessionDetail(p.sessionId, { preserveHistory: true });
        }
      },
      onTurnError: (p) => {
        const endedAt = terminalEndedAt(p.createdAt);
        sessionTurnRuntimeRef.current!.markTurnEnded(sid, p.turnId);
        if (activeSessionIdRef.current !== sid) return;
        setStreamingTurnId((cur) => (cur === p.turnId ? null : cur));
        setStoppingTurnId((cur) => (cur === p.turnId ? null : cur));
        const latestLiveStats = getSessionTelemetry(p.sessionId)?.stats;
        if (latestLiveStats) {
          setSessionStatsMap((prev) => ({
            ...prev,
            [p.sessionId]: latestLiveStats
          }));
        }
        clearLocalStreamRate(p.sessionId);
        // 轮次异常结束后静默对齐后端会话统计投影，确保本轮与累计费用与权威 HTTP 状态一致。
        const errorStatsRevision = ++sessionListRevision.current;
        void apiClient
          .listSessions()
          .then((list) => {
            if (errorStatsRevision !== sessionListRevision.current) return;
            setSessions(list);
            mergeSessionsStats(list);
          })
          .catch(() => {});
        // 主 Agent 异常退出而后台 Worker 仍在运行：服务端不会中止这些 Worker，其审批同样保留给用户确认。
        const workersActive = sessionTasksRef.current.some(
          (t) => t.parentTurnId === p.turnId && isAgentTaskActive(t.status)
        );
        markPendingApprovalsChanged();
        setPendingApprovals((prev) => settleEndedTurnPendingApprovals(prev, p.turnId, workersActive));
        setChatEntries((prev) =>
          prev.map((e) =>
            e.turnId === p.turnId && e.role === "assistant"
              ? settleEndedTurnTraces(
                  settleEndedTurnApprovals(
                    {
                      ...e,
                      isStreaming: false,
                      ...(endedAt ? { endedAt } : {}),
                      errorMessage: p.message,
                      ...(p.errorCategory ? { errorCategory: p.errorCategory } : {}),
                      ...(p.outcomeStatus ? { outcomeStatus: p.outcomeStatus } : {}),
                      ...(p.recoveryMode ? { recoveryMode: p.recoveryMode } : {}),
                      ...(p.sideEffectsObserved !== undefined ? { sideEffectsObserved: p.sideEffectsObserved } : {}),
                      ...(p.confirmedZeroExecution !== undefined ? { confirmedZeroExecution: p.confirmedZeroExecution } : {}),
                      ...(p.autoRetried !== undefined ? { autoRetried: p.autoRetried } : {}),
                      ...(p.diagnosticId ? { diagnosticId: p.diagnosticId } : {}),
                      ...(workersActive ? { awaitingWorkers: true } : {})
                    },
                    workersActive ? isWorkerApproval : undefined
                  )
                )
              : e
          )
        );
        pushToast(p.message, "error");
        const erroredEntry = streamBatch.peek(chatEntriesRef.current).find((e) => e.turnId === p.turnId && e.role === "assistant");
        if (replayGap || !erroredEntry || ((erroredEntry.content?.trim() ?? "") === "" && (erroredEntry.toolCalls?.length ?? 0) === 0)) {
          replayGap = false;
          void loadSessionDetail(p.sessionId, { preserveHistory: true });
        }
      },
      onBrowserStateUpdated: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        const { turnId: _ignoredTurnId, ...cleanState } = p;
        setBrowserState(cleanState);
      },
      onBrowserHandoffRequired: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setBrowserState((prev) => mergeBrowserStateOnHandoffRequired(prev, p));
        setRightCollapsed(false);
        setRightTab("browser");
        pushToast(
          `工作浏览器需要人工接管：${p.reason || "请完成登录后点击“交还给 Agent”"}`,
          "info"
        );
      },
      onBrowserHandoffResolved: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setBrowserState((prev) => mergeBrowserStateOnHandoffResolved(prev, p));
        pushToast(p.action === "resume" ? "已将工作浏览器交还给 Agent 继续执行" : "已取消本次人工接管");
        void apiClient
          .getBrowserState(p.sessionId)
          .then((latest) => {
            if (activeSessionIdRef.current === p.sessionId) {
              setBrowserState(latest);
            }
          })
          .catch(() => {});
      },
      onDesktopStateUpdated: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        const { turnId: _ignoredTurnId, ...cleanState } = p;
        setDesktopState((prev) => (isSameDesktopPublicState(prev, cleanState) ? prev : cleanState));
      },
      onDesktopHandoffRequired: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setDesktopState((prev) => ({
          sessionId: p.sessionId,
          supported: prev?.supported ?? true,
          enabled: prev?.enabled ?? true,
          stage: prev?.stage ?? "m1",
          binding: prev?.binding ?? {
            windowBindingId: p.windowBindingId,
            appName: p.appName,
            title: p.title,
            appId: "",
            mode: "background",
            capabilities: ["read"],
            grantedAt: new Date().toISOString(),
            expiresAt: new Date().toISOString(),
          },
          leaseBusy: false,
          handoffRequired: true,
          handoffReason: p.reason || "请完成登录或验证操作后交还给 Agent",
          actionPhase: "handoff",
          blockingReason: "handoff_pending",
          driverGeneration: prev?.driverGeneration ?? 0,
          error: null,
          updatedAt: new Date().toISOString(),
        }));
        pushToast(
          `电脑操作需要人工接管：${p.reason || "请手动完成后点击“交还给 Agent”"}`,
          "info"
        );
      },
      onDesktopHandoffResolved: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setDesktopState((prev) => (prev ? {
          ...prev,
          handoffRequired: false,
          handoffReason: null,
          actionPhase: prev.actionPhase === "handoff" ? "idle" : prev.actionPhase,
          blockingReason: prev.blockingReason === "handoff_pending" ? null : prev.blockingReason,
        } : prev));
        pushToast(
          p.action === "resume" ? "已将电脑操作交还给 Agent 继续执行" : "已取消本次电脑操作接管"
        );
        void apiClient
          .getDesktopState(p.sessionId)
          .then((latest) => {
            if (activeSessionIdRef.current === p.sessionId) {
              setDesktopState(latest);
            }
          })
          .catch(() => {});
      },
      onTaskDispatched: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => applyTaskDispatched(prev, p));
      },
      onTaskProgress: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => {
          const target = prev.find((t) => t.id === p.taskId);
          if (
            !target ||
            target.status === p.status ||
            target.status === "completed" ||
            target.status === "failed" ||
            target.status === "cancelled" ||
            target.status === "merged" ||
            target.status === "discarded"
          ) {
            return prev;
          }
          return applyTaskProgress(prev, {}, p).tasks;
        });
        taskProgress.push(p);
      },
      onTaskCompleted: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        // 主 Agent 提前退出后的最后一个后台 Worker 落定：按服务端任务记录确认后再提示可汇总。
        const turnId = p.task.parentTurnId;
        if (turnId && chatEntriesRef.current.some((e) => e.turnId === turnId && e.awaitingWorkers)) {
          const activeInTurn = (tasks: readonly AgentTaskRecord[]) =>
            tasks.some((t) => t.parentTurnId === turnId && isAgentTaskActive(t.status));
          if (activeInTurn(sessionTasksRef.current) && !activeInTurn(applyTaskCompleted(sessionTasksRef.current, p))) {
            pushToast("后台子 Agent 已全部结束，可让主 Agent 汇总结果", "info");
          }
        }
        setSessionTasks((prev) => applyTaskCompleted(prev, p));
      },
      onTaskOutOfScope: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) =>
          prev.map((t) => (t.id === p.taskId && resolveAgentTaskOutOfScope(t).length !== p.files.length
            ? { ...t, outOfScopeFiles: p.files }
            : t))
        );
        pushToast(`子 Agent「${resolveAgentTaskRoleLabel(p.role)}」的改动超出声明范围（${p.files.length} 个文件），已阻断采纳合并`, "error");
      },
      onWorktreeReady: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => applyWorktreeReady(prev, p));
        if (p.filesCount > 0) {
          setRightTab(tab => tab === "files" ? tab : "diff");
        }
        void apiClient
          .listSessionTasks(sid)
          .then((list) => {
            if (activeSessionIdRef.current === sid) setSessionTasks(list);
          })
          .catch(() => {});
      },
      onTaskMerged: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => applyTaskMerged(prev, p));
        if (p.checkpointId || (p.mergedFiles && p.mergedFiles.length > 0)) {
          void apiClient
            .listCheckpoints(sid)
            .then((list) => {
              if (activeSessionIdRef.current === sid) setCheckpoints(list);
            })
            .catch(() => {});
        }
      },
      onTaskDiscarded: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => applyTaskDiscarded(prev, p));
      },
      onTaskDraftSubmitted: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => upsertAgentTask(prev, p.task));
      },
      onWorkflowUpdated: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionWorkflows((prev) => {
          const next = upsertWorkflowRun(prev, p.run);
          sessionWorkflowsRef.current = next;
          return next;
        });
        const { shouldFetch, nextState } = shouldRefreshCheckpointsOnWorkflowUpdate(
          workflowCheckpointSyncRef.current[p.run.id],
          p.run
        );
        workflowCheckpointSyncRef.current[p.run.id] = nextState;
        if (shouldFetch) {
          void apiClient
            .listCheckpoints(sid)
            .then((list) => {
              if (activeSessionIdRef.current === sid) setCheckpoints(list);
            })
            .catch(() => {});
        }
      },
      onWorkflowDelta: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        const result = applyWorkflowRunDelta(sessionWorkflowsRef.current, p);
        if (!result.gap) {
          sessionWorkflowsRef.current = result.runs;
          setSessionWorkflows(result.runs);
          return;
        }
        if (workflowResyncRef.current.has(p.runId)) return;
        workflowResyncRef.current.add(p.runId);
        void apiClient
          .listSessionWorkflows(p.sessionId)
          .then((list) => {
            commitWorkflowRuns(p.sessionId, list);
          })
          .catch(() => {})
          .finally(() => workflowResyncRef.current.delete(p.runId));
      }
    });

    return () => {
      if (harnessUpdateTimer !== null) {
        window.clearTimeout(harnessUpdateTimer);
        harnessUpdateTimer = null;
      }
      unsubscribe();
      if (activeSessionIdRef.current === sid) {
        // 同一会话内重连（如运行时恢复）：先应用攒下的增量，不丢文本。
        streamBatch.flush();
      } else {
        // 切换会话：丢弃，避免把上一个会话的增量带进新会话（历史在回到该会话时从落库事件重新加载）。
        streamBatch.clear();
      }
      if (streamBatchRef.current === streamBatch) streamBatchRef.current = null;
    };
  }, [activeSessionId, runtimeStatus, loadSessionDetail, refreshQueue, refreshTurnInput, primeSessionApprovals, loadUsage, updateUsage,
    commitWorkflowRuns,
    pushToast, bumpLocalStreamRate, mergeSessionsStats, appendTurnInstruction, markPendingApprovalsChanged]);

  const syncHarnessListRef = useRef<() => Promise<unknown>>(syncHarnessList);
  syncHarnessListRef.current = syncHarnessList;

  /** 页面恢复焦点、可见性或宿主窗口还原时合并补拉，优先审批与轮次输入，延后引擎列表。 */
  useEffect(() => {
    if (runtimeStatus !== "online" || !activeSessionId) return;
    const sessionId = activeSessionId;
    const reportDiag = (phase: "raf1" | "raf2" | "resume-refresh", elapsedMs: number, refreshCount?: number) => {
      const snap = getWorkbenchVisibilitySnapshot();
      if (!snap || !window.creaoneHost?.reportRestoreDiag) return;
      window.creaoneHost.reportRestoreDiag({
        windowId: snap.windowId,
        seq: snap.seq,
        restoreSeq: snap.restoreSeq,
        phase,
        elapsedMs,
        ...(refreshCount !== undefined ? { refreshCount } : {}),
      });
    };
    const coalescer = createResumeRefreshCoalescer({
      onImmediate: (sid) => {
        if (activeSessionIdRef.current !== sid) return;
        const started = performance.now();
        void refreshApprovalsFromSignal(sid);
        // 另一个窗口可能已登记或处理了「停止当前轮并发送」，回到窗口时重新读取。
        void refreshTurnInput(sid);
        reportDiag("resume-refresh", performance.now() - started, 2);
      },
      onDeferred: (sid) => {
        if (activeSessionIdRef.current !== sid) return;
        void syncHarnessListRef.current();
      },
    });
    const triggerResume = (source: "focus" | "visibility" | "host") => {
      if (!isWorkbenchVisible()) return;
      const snap = getWorkbenchVisibilitySnapshot();
      const triggered = coalescer.trigger(sessionId, source, snap?.seq);
      if (triggered && source === "host" && snap && window.creaoneHost?.reportRestoreDiag) {
        const started = performance.now();
        window.requestAnimationFrame(() => {
          reportDiag("raf1", performance.now() - started);
          window.requestAnimationFrame(() => {
            reportDiag("raf2", performance.now() - started);
          });
        });
      }
    };
    const onFocus = () => triggerResume("focus");
    const onVisibility = () => triggerResume("visibility");
    const unsubscribeHost = subscribeWorkbenchWindowState(() => triggerResume("host"));
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    const unsubscribe = window.creaoneHost?.onActivityChanged?.((change) => {
      if (change && !change.approvalsChanged) return;
      void refreshApprovalsFromSignal(sessionId);
    });
    return () => {
      coalescer.dispose();
      unsubscribeHost();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      unsubscribe?.();
    };
  }, [activeSessionId, runtimeStatus, refreshApprovalsFromSignal, refreshTurnInput]);

  /** 桌面检查由主进程负责；先订阅，再取快照，托盘重建后也不会漏掉已完成的检查。 */
  useEffect(() => {
    const host = window.creaoneHost;
    if (!host?.getUpdateCheckResult || !host.onUpdateCheckResult) return;
    let active = true;
    let receivedEvent = false;
    const stop = host.onUpdateCheckResult(result => {
      receivedEvent = true;
      if (!active) return;
      setUpdateCheckResult(result);
      setUpdateError(null);
    });
    void host.getUpdateCheckResult().then(result => {
      if (active && !receivedEvent && result) setUpdateCheckResult(result);
    }).catch(() => {});
    return () => { active = false; stop(); };
  }, []);

  /** 应用启动并连接 Runtime 后按配置异步静默检查一次更新（失败静默不弹窗） */
  useEffect(() => {
    if (window.creaoneHost?.getUpdateCheckResult && window.creaoneHost.onUpdateCheckResult) return;
    if (runtimeStatus !== "online" || !updateConfig || startupUpdateCheckedRef.current) return;
    startupUpdateCheckedRef.current = true;
    if (!updateConfig.autoCheckOnStartup) return;

    let cancelled = false;
    void apiClient
      .checkAppUpdate()
      .then((res) => {
        if (cancelled) return;
        setUpdateCheckResult(res);
        setUpdateError(null);

      })
      .catch(() => {
        // 启动静默检查失败时不弹窗、不打扰用户
      });

    return () => {
      cancelled = true;
    };
  }, [runtimeStatus, updateConfig]);

  /** 刷新会话记忆列表 */
  useEffect(() => {
    if (runtimeStatus !== "online") return;
    const controller = new AbortController();
    void apiClient
      .listMemories(activeWorkspaceId ?? undefined, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setMemories(list);
      })
      .catch(() => {});
    return () => {
      controller.abort();
    };
  }, [activeWorkspaceId, runtimeStatus]);

  const activeWorkspace = useMemo(
    () => workspaces.find((w) => w.id === activeWorkspaceId) ?? null,
    [workspaces, activeWorkspaceId]
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );


  const activeHarness = useMemo<HarnessId>(
    () => normalizeHarnessId(activeSession?.activeHarness ?? draftHarnessId),
    [activeSession?.activeHarness, draftHarnessId]
  );

  // F05/G03/G05：联网且当前会话存在可定位草稿附件（含已标记失效的缺件）时向服务端复查真实可读性；
  // 分离在途与已完成记录，切走会话取消时释放当前代次 token 并在返回时允许重查。
  const attachmentCheckTrackerRef = useRef<ReturnType<typeof createAttachmentCheckTracker> | null>(null);
  attachmentCheckTrackerRef.current ??= createAttachmentCheckTracker();
  useEffect(() => {
    const tracker = attachmentCheckTrackerRef.current!;
    if (runtimeStatus !== "online") {
      tracker.resetAll();
      return;
    }
    if (!activeSessionId) return;
    const inputs = draftsToCheckableAttachmentInputs(
      attachmentDraftsRef.current[activeSessionId] ?? EMPTY_ATTACHMENTS,
    );
    if (inputs.length === 0) return;
    const signature = `${activeSessionId}|${activeHarness}|${inputs.map((item) =>
      "path" in item ? `p:${item.path}` : `${item.kind}:${item.id}`
    ).sort().join(",")}`;
    const token = tracker.begin(signature);
    if (token === null) return;
    let cancelled = false;
    void apiClient.checkAttachments(activeSessionId, inputs, activeHarness).then((checked) => {
      if (cancelled) return;
      if (!tracker.finish(signature, token, true)) return;
      const available = checked?.available ?? [];
      const unavailable = checked?.unavailable ?? [];
      if (!available.length && !unavailable.length) return;
      let missingNames: string[] = [];
      commitAttachmentDrafts((prev) => {
        const current = prev[activeSessionId];
        if (!current || current.length === 0) return prev;
        const applied = reconcileCheckedAttachments(current, available, unavailable);
        if (applied.next === current) return prev;
        missingNames = applied.missingNames;
        return { ...prev, [activeSessionId]: applied.next };
      });
      if (missingNames.length > 0) {
        pushToast(
          `部分草稿附件文件已移走或不可读，已标记失败：${[...new Set(missingNames)].slice(0, 3).join("、")}`,
          "error",
        );
      }
    }).catch(() => {
      // 单次在线检查网络抖动时不破坏本地草稿，释放代次允许后续切换或重连重试
      tracker.finish(signature, token, false);
    });
    return () => {
      cancelled = true;
      tracker.cancel(signature, token);
      // 会话切换或卸载时使该会话已完成缓存失效，确保 A→B→A 返回时重新核验。
      tracker.invalidateSession(activeSessionId);
    };
  }, [runtimeStatus, activeSessionId, activeHarness, attachmentDrafts, commitAttachmentDrafts, pushToast]);

  const activeHarnessInfo = useMemo<HarnessInfo>(
    () =>
      harnesses.find((h) => h.id === activeHarness) ??
      DEFAULT_HARNESS_LIST.find((h) => h.id === activeHarness) ??
      DEFAULT_HARNESS_LIST[0],
    [harnesses, activeHarness]
  );

  const selectedHarnessModelSource = useMemo<"default" | "native" | "creaone">(() => {
    if (activeHarness === "creaone-native") return "native";
    const explicit = harnessProvidersMap[activeHarness];
    const currentKey = activeSessionId ?? "__new_session__";
    if (explicit?.sessionId === currentKey) {
      if (explicit.modelSource) return explicit.modelSource;
      if (explicit.providerId) return "creaone";
      if (harnessModelsMap[activeHarness]?.sessionId === currentKey &&
          harnessModelsMap[activeHarness]?.modelId) return "native";
      return "default";
    }
    if (activeSession?.activeHarness === activeHarness) {
      if (activeSession.activeModelSource) return activeSession.activeModelSource;
      if (activeSession.activeProvider) return "creaone";
      if (activeSession.activeModel) return "native";
      return "default";
    }
    if (activeHarnessInfo.sharedConnectionId) return "creaone";
    return ["claude-code", "codex", "opencode", "mimo-code", "omp", "deepseek-harness"].includes(activeHarness)
      || !activeHarnessInfo.defaultModel ? "default" : "native";
  }, [
    activeHarness,
    activeHarnessInfo.defaultModel,
    activeHarnessInfo.sharedConnectionId,
    activeSession,
    activeSessionId,
    harnessModelsMap,
    harnessProvidersMap
  ]);

  const selectedHarnessProviderId = useMemo(() => {
    if (activeHarness === "creaone-native" || selectedHarnessModelSource !== "creaone") return "";
    const explicit = harnessProvidersMap[activeHarness];
    const currentKey = activeSessionId ?? "__new_session__";
    return explicit?.sessionId === currentKey ? explicit.providerId :
      (activeSession?.activeHarness === activeHarness ? activeSession.activeProvider : undefined) ??
      activeHarnessInfo.sharedConnectionId ?? "";
  }, [
    activeHarness,
    activeHarnessInfo.sharedConnectionId,
    activeSession,
    activeSessionId,
    harnessProvidersMap,
    selectedHarnessModelSource
  ]);

  const selectedHarnessModelId = useMemo(() => {
    if (activeHarness === "creaone-native") {
      return parseModelKey(selectedModelKey)?.modelId ?? "";
    }
    const currentKey = activeSessionId ?? "__new_session__";
    const explicitModel = harnessModelsMap[activeHarness]?.sessionId === currentKey
      ? harnessModelsMap[activeHarness].modelId : undefined;
    const preferred = explicitModel ??
      (activeSession?.activeHarness === activeHarness ? activeSession.activeModel : undefined);
    const sharedModels = agentModelConnections.find(
      (connection) => connection.id === selectedHarnessProviderId
    )?.models ?? [];
    return resolveSelectedHarnessModel(activeHarnessInfo, selectedHarnessModelSource, {
      preferredModelId: preferred,
      sharedModels,
      sharedDefaultModelId: activeHarnessInfo.sharedModelId
    });
  }, [
    activeHarness,
    activeHarnessInfo,
    activeSession,
    activeSessionId,
    harnessModelsMap,
    agentModelConnections,
    selectedHarnessModelSource,
    selectedHarnessProviderId,
    selectedModelKey
  ]);

  const setSelectedHarnessModelId = useCallback((
    harnessId: HarnessId,
    modelId: string,
    providerId = "",
    modelSource?: "default" | "native" | "creaone"
  ) => {
    const sessionId = activeSessionId ?? "__new_session__";
    const source = modelSource ?? (providerId ? "creaone" : modelId ? "native" : "default");
    const effectiveModelId = source === "default" ? "" : modelId;
    setHarnessModelsMap((prev) => ({ ...prev, [harnessId]: { sessionId, modelId: effectiveModelId } }));
    setHarnessProvidersMap((prev) => ({
      ...prev,
      [harnessId]: { sessionId, providerId: source === "creaone" ? providerId : "", modelSource: source }
    }));
    // 切换同一 Agent 的模型/来源时立即重新校验思考等级，不兼容档位重置为 auto，避免之后切回时误带旧值。
    const info = harnesses.find((item) => item.id === harnessId) ??
      DEFAULT_HARNESS_LIST.find((item) => item.id === harnessId);
    const connection = source === "creaone" && providerId
      ? agentModelConnections.find((item) => item.id === providerId)
      : undefined;
    persistReasoningMap((prev) => {
      const requested = readStoredSessionReasoning(prev, sessionId, harnessId);
      if (requested === "auto") return prev;
      const checked = resolveComposerReasoningState({
        harnessId,
        modelSource: source,
        modelId: effectiveModelId || undefined,
        sharedProtocol: connection?.protocol,
        sharedUpstreamProtocol: connection?.upstreamProtocol,
        harnessModels: info?.models,
        harnessDefaultModel: info?.defaultModel,
        requestedLevel: requested
      });
      return checked.effectiveLevel === requested
        ? prev
        : writeStoredSessionReasoning(prev, sessionId, harnessId, "auto");
    });
  }, [activeSessionId, agentModelConnections, harnesses, persistReasoningMap]);

  /** 按当前「会话 + Agent + 模型来源 + 模型 + 协议」实时校验的思考等级状态。 */
  const composerReasoningState = useMemo(() => {
    const sessionKey = activeSessionId ?? "__new_session__";
    const requested = readStoredSessionReasoning(reasoningBySession, sessionKey, activeHarness);
    if (activeHarness === "creaone-native") {
      const parsed = parseModelKey(selectedModelKey);
      const provider = parsed ? models.find((item) => item.id === parsed.providerId) : models[0];
      const modelId = parsed?.modelId ?? provider?.models[0];
      return resolveComposerReasoningState({
        harnessId: activeHarness,
        modelSource: "native",
        modelId,
        providerApiType: provider?.apiType,
        configuredReasoningLevels: provider?.reasoningModels?.[modelId ?? ""]?.levels,
        requestedLevel: requested
      });
    }
    const connection = selectedHarnessModelSource === "creaone" && selectedHarnessProviderId
      ? agentModelConnections.find((item) => item.id === selectedHarnessProviderId)
      : undefined;
    return resolveComposerReasoningState({
      harnessId: activeHarness,
      modelSource: selectedHarnessModelSource,
      modelId: selectedHarnessModelId || undefined,
      sharedProtocol: connection?.protocol,
      sharedUpstreamProtocol: connection?.upstreamProtocol,
      harnessModels: activeHarnessInfo.models,
      harnessDefaultModel: activeHarnessInfo.defaultModel,
      requestedLevel: requested
    });
  }, [
    activeHarness,
    activeHarnessInfo.defaultModel,
    activeHarnessInfo.models,
    activeSessionId,
    agentModelConnections,
    models,
    reasoningBySession,
    selectedHarnessModelId,
    selectedHarnessModelSource,
    selectedHarnessProviderId,
    selectedModelKey
  ]);
  const supportedReasoningLevels = composerReasoningState.supportedLevels;
  const reasoningLevel = composerReasoningState.effectiveLevel;
  const setReasoningLevel = useCallback((level: ReasoningLevel) => {
    const sessionKey = activeSessionIdRef.current ?? "__new_session__";
    const nextLevel = level === "auto" || supportedReasoningLevels.includes(level) ? level : "auto";
    persistReasoningMap((prev) => writeStoredSessionReasoning(prev, sessionKey, activeHarness, nextLevel));
  }, [activeHarness, persistReasoningMap, supportedReasoningLevels]);

  /** 当前选中模型的上下文窗口解析结果（优先后端权威解析，缺省时本地离线估算） */
  const currentModelContextResolution = useMemo<ContextWindowResolution | null>(() => {
    if (activeHarness !== "creaone-native") {
      const raw = (activeSessionId && sessionStatsMap[activeSessionId]) || activeSession?.stats;
      if (raw?.contextWindow && raw.windowModelId === selectedHarnessModelId && raw.contextWindowSource === "discovered") {
        return { tokens: raw.contextWindow, source: "discovered", detail: "当前引擎实时上报" };
      }
      const matched = activeHarnessInfo.models.find((m) => m.id === selectedHarnessModelId);
      return matched?.contextWindow
        ? { tokens: matched.contextWindow, source: "discovered", detail: "引擎模型清单上报" }
        : null;
    }
    const parsed = parseModelKey(selectedModelKey);
    if (!parsed) return null;

    const serverItem = modelContextWindows[selectedModelKey];
    if (serverItem) {
      return { ...serverItem };
    }

    const providerDefaultItem = modelContextWindows[buildModelKey(parsed.providerId, "*")];
    const providerDefault =
      providerDefaultItem && providerDefaultItem.source === "user"
        ? providerDefaultItem.tokens
        : undefined;
    const magpieInfo = magpieStatus?.models.find((m) => m.id === parsed.modelId);
    const discovered = magpieInfo
      ? {
          totalContextWindow: magpieInfo.contextWindow,
          maxInputTokens: magpieInfo.maxInputTokens,
          maxOutputTokens: magpieInfo.maxOutputTokens,
          theoreticalMaxContextWindow: magpieInfo.theoreticalMaxContextWindow,
          routingKind: magpieInfo.routingKind,
          routingCapacityConfidence: magpieInfo.routingCapacityConfidence
        }
      : discoveredContextWindows[selectedModelKey] ?? discoveredContextWindows[parsed.modelId];

    return resolveContextWindow({
      modelId: parsed.modelId,
      providerDefault,
      discovered
    });
  }, [
    activeHarness,
    activeHarnessInfo,
    activeSessionId, activeSession, sessionStatsMap,
    selectedHarnessModelId,
    selectedModelKey,
    modelContextWindows,
    magpieStatus,
    discoveredContextWindows
  ]);

  const currentModelContextWindow = currentModelContextResolution?.tokens ?? 0;

  /** 当前活跃会话的实时遥测统计（上下文窗口一律以当前模型实时解析值为准，仅解析失败时回退历史值） */
  const sessionStats = useMemo<SessionStats>(() => {
    const raw =
      (activeSessionId ? sessionStatsMap[activeSessionId] : undefined) ??
      activeSession?.stats;
    const resolvedTokens = currentModelContextResolution?.tokens ?? 0;
    const resolvedSource = currentModelContextResolution?.source;
    if (!raw) {
      return {
        ...createEmptySessionStats(resolvedTokens),
        ...(resolvedSource ? { contextWindowSource: resolvedSource } : {})
      };
    }
    const effectiveWindow =
      resolvedTokens > 0
        ? resolvedTokens
        : activeHarness === "creaone-native" && raw.contextWindow > 0
          ? raw.contextWindow
          : 0;
    return {
      ...raw,
      contextWindow: effectiveWindow,
      contextWindowSource:
        resolvedTokens > 0 && resolvedSource
          ? resolvedSource
          : activeHarness === "creaone-native" && raw.contextWindow > 0
            ? raw.contextWindowSource
            : undefined
    };
  }, [activeSessionId, sessionStatsMap, activeSession, currentModelContextResolution, activeHarness]);

  const activateSession = useCallback(
    async (target: Session, focus?: RunFocus) => {
      if (activeSessionIdRef.current !== target.id) resetActiveSessionData();
      switchActiveSessionId(target.id);
      setRunFocus(focus ?? null);
      setMainView("chat");
      setActiveWorkspaceId(target.workspaceId);
      setActiveScene(target.scene);
      setActivePermissionMode(normalizePermissionMode(target.permissionMode));
      draftHarnessManualRef.current = false;
      setRightTab(resolveSceneMeta(target.scene, scenesRef.current).defaultRightTab);
      setCollapsedSpaces((prev) => ({ ...prev, [target.workspaceId]: false }));
      setCacheDirty(false);
      setStudioSelectedNodeId(null);
      setStudioSelectedRunId(null);
      await loadSessionDetail(target.id);
    },
    [loadSessionDetail, resetActiveSessionData, switchActiveSessionId]
  );

  const receiveSession = useCallback(async (target: Session, options: { activate: boolean; focus?: RunFocus }) => {
    if (!options.activate && sessionsRef.current.some(item => item.id === target.id)) return;
    sessionListRevision.current++;
    const upsert = (list: Session[]) => [target, ...list.filter(item => item.id !== target.id)];
    sessionsRef.current = upsert(sessionsRef.current);
    setSessions(upsert);
    mergeSessionsStats([target]);
    if (options.activate) await activateSession(target, options.focus);
  }, [activateSession, mergeSessionsStats]);

  const selectSession = useCallback(async (id: string) => {
    const reqId = ++selectRequestRef.current;
    const target = sessionsRef.current.find(item => item.id === id);
    if (target) {
      await activateSession(target);
      return;
    }
    // P1-03：缓存未命中（如刚新建的助手话题或独立执行会话）时按需拉取并防乱序接入。
    try {
      const fetched = await apiClient.getSession(id);
      if (reqId !== selectRequestRef.current || !fetched) return;
      await receiveSession(fetched, { activate: true });
    } catch (error) {
      if (reqId !== selectRequestRef.current) return;
      pushToast(error instanceof Error ? error.message : "打开目标会话失败", "error");
    }
  }, [activateSession, receiveSession, pushToast]);

  const consumeStorageRequest = useCallback((sessionId: string) => {
    setStorageRequest(previous => previous?.sessionId === sessionId ? null : previous);
  }, []);

  const openStoragePanel = useCallback(async (sessionId: string, scope: "session" | "all" = "session",
    options: { selection?: string[]; expandFiles?: boolean } = {}) => {
    if (!sessionsRef.current.some(session => session.id === sessionId)) return;
    setSettingsOpen(false);
    setDeliverable(null);
    setMainView("chat");
    await selectSession(sessionId);
    setRightTab("files");
    setRightCollapsed(false);
    setStorageRequest({
      sessionId, scope,
      ...(options.selection?.length ? { selection: options.selection } : {}),
      ...(options.expandFiles ? { expandFiles: true } : {}),
      nonce: Date.now(),
    });
  }, [selectSession]);

  /** 本轮回复直达右侧「变更」并定位对应轮次组；不改动用户原有的右栏折叠偏好以外的折叠状态。 */
  const openTurnDiff = useCallback((turnId: string, options?: { source?: "main" | "worktree"; groupKey?: string }) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || !turnId) return;
    setDeliverable(null);
    setRightTab("diff");
    setRightCollapsed(false);
    try { localStorage.setItem("creaone.panelOpen", "true"); } catch { /* 忽略存储失败 */ }
    evidenceFocusNonceRef.current += 1;
    setDiffFocusRequest({
      sessionId,
      turnId,
      ...(options?.source ? { source: options.source } : {}),
      ...(options?.groupKey ? { groupKey: options.groupKey } : {}),
      nonce: evidenceFocusNonceRef.current,
    });
  }, []);

  const clearDiffFocusRequest = useCallback(() => setDiffFocusRequest(null), []);

  /** 本轮回复直达表格预览；RightPanel 只切换选中表格，保留用户筛选与排序。 */
  const openTurnTable = useCallback((turnId: string) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || !turnId) return;
    setDeliverable(null);
    setRightTab("table");
    setRightCollapsed(false);
    try { localStorage.setItem("creaone.panelOpen", "true"); } catch { /* 忽略存储失败 */ }
    evidenceFocusNonceRef.current += 1;
    setTableFocusRequest({ sessionId, turnId, nonce: evidenceFocusNonceRef.current });
  }, []);

  const clearTableFocusRequest = useCallback(() => setTableFocusRequest(null), []);

  /** 选择工作空间 */
  const selectWorkspace = useCallback(
    async (workspaceId: string) => {
      const ws = workspaces.find((w) => w.id === workspaceId);
      if (!ws) return;
      setActiveWorkspaceId(ws.id);
      setCollapsedSpaces((prev) => ({ ...prev, [ws.id]: false }));
      const firstSess = sessions.find((s) => !s.assistantTopicKind && s.workspaceId === ws.id);
      if (firstSess) {
        await selectSession(firstSess.id);
      } else {
        setMainView("chat");
        switchActiveSessionId(null);
        const nextScene: SceneType = ws.kind === "personal" ? "office" : "coding";
        setActiveScene(nextScene);
        setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
        resetPendingDraftHarness();
        setRightTab(resolveSceneMeta(nextScene, scenesRef.current).defaultRightTab);
        resetActiveSessionData();
      }
    },
    [workspaces, sessions, selectSession, resetActiveSessionData, resetPendingDraftHarness]
  );

  /** 创建工作空间 */
  const createWorkspace = useCallback(
    async (input: CreateWorkspaceInput): Promise<Workspace | null> => {
      try {
        const created = await apiClient.createWorkspace(input);
        setSearchQuery("");
        workspaceListRevisionRef.current++;
        workspaceConfirmedOrderRef.current = [
          created,
          ...workspaceConfirmedOrderRef.current.filter((item) => item.id !== created.id)
        ];
        setWorkspaces((prev) => (
          prev.some((item) => item.id === created.id) ? prev : [created, ...prev]
        ));
        setActiveWorkspaceId(created.id);
        switchActiveSessionId(null);
        const nextScene: SceneType = created.kind === "personal" ? "office" : "coding";
        setActiveScene(nextScene);
        setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
        resetPendingDraftHarness();
        setRightTab(resolveSceneMeta(nextScene, scenesRef.current).defaultRightTab);
        resetActiveSessionData();
        pushToast(`已创建${created.kind === "coding" ? "项目" : "个人"}空间「${created.name}」`);
        return created;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "创建工作空间失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast, resetActiveSessionData, resetPendingDraftHarness]
  );

  const reorderWorkspaces = useCallback(
    async (ids: string[]): Promise<boolean> => {
      const current = workspacesRef.current;
      const byId = new Map(current.map((workspace) => [workspace.id, workspace]));
      const next = ids.map((id) => byId.get(id));
      if (next.length !== current.length || next.some((workspace) => !workspace)) {
        pushToast("工作空间列表已变化，请刷新后重试", "error");
        return false;
      }
      const requestId = ++workspaceReorderRequestRef.current;
      const listRevision = workspaceListRevisionRef.current;
      const nextWorkspaces = next as Workspace[];
      workspacesRef.current = nextWorkspaces;
      setWorkspaces(nextWorkspaces);

      const run = workspaceReorderChainRef.current.catch(() => undefined).then(async () => {
        try {
          const persisted = await apiClient.reorderWorkspaces(ids);
          workspaceConfirmedOrderRef.current = mergeConfirmedWorkspaceOrder(
            workspaceConfirmedOrderRef.current,
            persisted
          );
          if (requestId === workspaceReorderRequestRef.current
            && listRevision === workspaceListRevisionRef.current) {
            let latest = persisted;
            try {
              latest = await apiClient.listWorkspaces();
            } catch {
            }
            if (listRevision === workspaceListRevisionRef.current) {
              workspaceConfirmedOrderRef.current = latest;
            }
            if (requestId === workspaceReorderRequestRef.current
              && listRevision === workspaceListRevisionRef.current) {
              workspacesRef.current = latest;
              setWorkspaces(latest);
            }
          }
          return true;
        } catch (err) {
          if (requestId === workspaceReorderRequestRef.current) {
            if (listRevision === workspaceListRevisionRef.current) {
              try {
                const fresh = await apiClient.listWorkspaces();
                if (listRevision === workspaceListRevisionRef.current) {
                  workspaceConfirmedOrderRef.current = fresh;
                  if (requestId === workspaceReorderRequestRef.current) {
                    workspacesRef.current = fresh;
                    setWorkspaces(fresh);
                  }
                }
              } catch {
                if (requestId === workspaceReorderRequestRef.current
                  && listRevision === workspaceListRevisionRef.current) {
                  const fallback = workspaceRollbackOrder(
                    current,
                    workspaceConfirmedOrderRef.current
                  );
                  workspacesRef.current = fallback;
                  setWorkspaces(fallback);
                }
              }
            }
            pushToast(err instanceof Error ? err.message : "调整工作空间顺序失败", "error");
          }
          return false;
        }
      });
      workspaceReorderChainRef.current = run.then(() => undefined, () => undefined);
      return run;
    },
    [pushToast]
  );

  /** 删除工作空间 */
  const deleteWorkspace = useCallback(
    async (id: string) => {
      try {
        const affectedSessionIds = sessionsRef.current
          .filter((s) => s.workspaceId === id)
          .map((s) => s.id);
        await apiClient.deleteWorkspace(id);
        for (const sid of affectedSessionIds) {
          sessionMessageCacheRef.current!.delete(sid);
          hydratedSessionIdsRef.current.delete(sid);
          sessionTurnRuntimeRef.current!.deleteSession(sid);
          dropSessionDrafts(sid);
        }
        const remaining = workspaces.filter((w) => w.id !== id);
        workspaceListRevisionRef.current++;
        workspaceConfirmedOrderRef.current = workspaceConfirmedOrderRef.current.filter(
          (workspace) => workspace.id !== id
        );
        setWorkspaces(remaining);
        sessionListRevision.current++;
        setSessions((prev) => prev.filter((s) => s.workspaceId !== id));
        if (activeWorkspaceId === id) {
          if (remaining.length) {
            await selectWorkspace(remaining[0].id);
          } else {
            setActiveWorkspaceId(null);
            switchActiveSessionId(null);
            setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
            resetPendingDraftHarness();
            resetActiveSessionData();
          }
        }
        pushToast("已删除工作空间");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除工作空间失败";
        pushToast(msg, "error");
      }
    },
    [activeWorkspaceId, dropSessionDrafts, pushToast, resetActiveSessionData, resetPendingDraftHarness, selectWorkspace, workspaces]
  );

  /** 创建新会话 */
  const createSession = useCallback(
    async (workspaceId?: string, scene?: SceneType, permissionMode?: PermissionMode): Promise<Session | null> => {
      const targetWsId = workspaceId ?? activeWorkspaceId ?? workspaces[0]?.id;
      if (!targetWsId) {
        pushToast("请先创建一个工作空间", "error");
        return null;
      }
      const ws = workspaces.find((w) => w.id === targetWsId);
      const targetScene = scene ?? (targetWsId === activeWorkspaceId
        ? activeScene
        : ws?.kind === "personal" ? "office" : "coding");
      const targetPermissionMode = targetWsId !== activeWorkspaceId ? permissionMode : resolveNewSessionPermissionMode({
        activeSessionId,
        activePermissionMode,
        explicitPermissionMode: permissionMode
      });
      const wasEmptySession = activeSessionIdRef.current === null && targetWsId === activeWorkspaceId;
      const selection = ++selectionRevision.current;
      const targetHarness = !activeSessionIdRef.current && draftHarnessManualRef.current
        ? resolvePendingDraftHarness()
        : resolveDefaultHarnessId(agentConfigRef.current.defaultHarnessId, harnessesRef.current);
      try {
        const created = await apiClient.createSession({
          workspaceId: targetWsId,
          scene: targetScene,
          harnessId: targetHarness,
          ...(targetPermissionMode ? { permissionMode: targetPermissionMode } : {})
        });
        if (selection !== selectionRevision.current) {
          await receiveSession(created, { activate: false });
          return null;
        }
        if (wasEmptySession) {
          moveDraftsForNewSession(NEW_SESSION_DRAFT_KEY, created.id);
        }
        setSearchQuery("");
        sessionListRevision.current++;
        setSessions((prev) => [created, ...prev]);
        setActiveWorkspaceId(created.workspaceId);
        const previousSessionId = activeSessionIdRef.current;
        switchActiveSessionId(created.id);
        setActiveScene(created.scene);
        setActivePermissionMode(normalizePermissionMode(created.permissionMode));
        draftHarnessManualRef.current = false;
        draftHarnessIdRef.current = targetHarness;
        setDraftHarnessId(targetHarness);
        setRightTab(resolveSceneMeta(created.scene, scenesRef.current).defaultRightTab);
        setCollapsedSpaces((prev) => ({ ...prev, [created.workspaceId]: false }));
        resetActiveSessionData(previousSessionId);
        hydratedSessionIdsRef.current.add(created.id);
        // 新建会话没有详情加载，必须主动拉起审批快照并复用同一套重试，否则接口抖动后发送会一直卡在 idle。
        primeSessionApprovals(created.id);
        setSessionStatsMap((prev) => ({
          ...prev,
          [created.id]: created.stats ?? createEmptySessionStats(currentModelContextWindow)
        }));
        return created;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "新建会话失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [
      activeSessionId,
      activeWorkspaceId,
      workspaces,
      activeScene,
      activePermissionMode,
      currentModelContextWindow,
      moveDraftsForNewSession,
      primeSessionApprovals,
      pushToast,
      receiveSession,
      resetActiveSessionData,
      resolvePendingDraftHarness,
      switchActiveSessionId
    ]
  );

  /** 只读导入外部 Agent 历史，并在本地直接打开结果会话；不会触发模型请求。 */
  const importExternalSession = useCallback(
    async (input: ExternalSessionRef & {
      workspaceId?: string;
      createWorkspace?: boolean;
      mode: "resume" | "history";
    }): Promise<ExternalSessionImportResult | null> => {
      try {
        const selection = ++selectionRevision.current;
        const result = await apiClient.importExternalSession(input);
        const { session, workspace } = result;
        setSearchQuery("");
        workspaceListRevisionRef.current++;
        workspaceConfirmedOrderRef.current = workspaceConfirmedOrderRef.current.some(
          (item) => item.id === workspace.id
        )
          ? workspaceConfirmedOrderRef.current.map((item) => (
              item.id === workspace.id ? workspace : item
            ))
          : [workspace, ...workspaceConfirmedOrderRef.current];
        setWorkspaces((prev) => {
          const exists = prev.some((item) => item.id === workspace.id);
          return exists
            ? prev.map((item) => item.id === workspace.id ? workspace : item)
            : [workspace, ...prev];
        });
        if (selection !== selectionRevision.current) {
          await receiveSession(session, { activate: false });
          return null;
        }
        sessionListRevision.current++;
        setSessions((prev) => [session, ...prev.filter((item) => item.id !== session.id)]);
        setActiveWorkspaceId(workspace.id);
        // 切换前记住旧会话 ID：resetActiveSessionData 会用它将旧消息写回旧缓存，
        // 避免把上一个会话的消息错写到刚导入的新会话，导致首屏闪出旧内容。
        const previousSessionId = activeSessionIdRef.current;
        switchActiveSessionId(session.id);
        setActiveScene(session.scene);
        setActivePermissionMode(normalizePermissionMode(session.permissionMode));
        setDraftHarnessId(session.activeHarness ?? "creaone-native");
        draftHarnessManualRef.current = false;
        setCollapsedSpaces((prev) => ({ ...prev, [workspace.id]: false }));
        setRightTab(resolveSceneMeta(session.scene, scenesRef.current).defaultRightTab);
        resetActiveSessionData(previousSessionId);
        setCacheDirty(false);
        setStudioSelectedNodeId(null);
        setStudioSelectedRunId(null);
        setSessionStatsMap((prev) => ({
          ...prev,
          [session.id]: session.stats ?? createEmptySessionStats(currentModelContextWindow)
        }));
        await loadSessionDetail(session.id);
        const count = result.createdSession ? result.totalImported : result.importedMessages;
        const pauseWarning = result.warnings.find((warning) =>
          /无法可靠判断对应关系|缺少可核实/u.test(warning));
        const message = result.truncated
          ? pauseWarning ?? (
            input.mode === "resume"
              ? `已导入 ${count} 条消息；历史尚未完整，原线程暂未绑定，请再次导入剩余内容`
              : `已导入 ${count} 条消息，仍有后续历史可再次导入`
          )
          : result.createdSession
            ? `已导入 ${count} 条可见历史${result.resumeBound ? "，并绑定原线程" : ""}`
            : result.importedMessages
              ? `已补充 ${result.importedMessages} 条新消息`
              : input.mode === "resume" && result.resumeBound
                ? "来源会话没有新增消息，原线程续接已恢复"
                : "来源会话没有新增消息";
        pushToast(message, pauseWarning ? "error" : "info");
        return result;
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "导入 Agent 会话失败", "error");
        return null;
      }
    },
    [
      currentModelContextWindow,
      loadSessionDetail,
      pushToast,
      receiveSession,
      resetActiveSessionData,
      switchActiveSessionId,
    ]
  );

  /** 手动重命名会话标题（同步将后端 title_auto 置为 0，防止后续自动总结覆盖） */
  const renameSession = useCallback(
    async (sessionId: string, title: string): Promise<Session | null> => {
      const trimmed = title.trim();
      if (!trimmed) {
        pushToast("会话标题不能为空", "error");
        return null;
      }
      if (trimmed.length > 80) {
        pushToast("会话标题不能超过 80 个字符", "error");
        return null;
      }
      try {
        const updated = await apiClient.updateSession(sessionId, { title: trimmed });
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        pushToast("已更新会话标题");
        return updated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "重命名会话失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  const pinningSessionIdsRef = useRef<Set<string>>(new Set());

  /** 切换会话置顶状态：先乐观更新侧栏分组，失败时回滚至原状态。 */
  const togglePinSession = useCallback(
    async (sessionId: string): Promise<Session | null> => {
      if (pinningSessionIdsRef.current.has(sessionId)) return null;
      const target = sessionsRef.current.find((s) => s.id === sessionId);
      if (!target) return null;
      const nextPinned = !target.pinned;
      const previous = target;
      const optimisticAt = nextPinned ? new Date().toISOString() : null;
      pinningSessionIdsRef.current.add(sessionId);
      setSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId
            ? { ...s, pinned: nextPinned, pinnedAt: optimisticAt }
            : s
        )
      );
      try {
        const updated = await apiClient.updateSession(sessionId, { pinned: nextPinned });
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        pushToast(nextPinned ? "已置顶会话" : "已取消置顶");
        return updated;
      } catch (err) {
        setSessions((prev) => prev.map((s) => (s.id === previous.id ? previous : s)));
        const msg = err instanceof Error ? err.message : (nextPinned ? "置顶会话失败" : "取消置顶失败");
        pushToast(msg, "error");
        return null;
      } finally {
        pinningSessionIdsRef.current.delete(sessionId);
      }
    },
    [pushToast]
  );

  /** 删除会话 */
  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await apiClient.deleteSession(sessionId);
        clearSessionPanelState(localStorage, sessionId);
        sessionMessageCacheRef.current!.delete(sessionId);
        hydratedSessionIdsRef.current.delete(sessionId);
        sessionTurnRuntimeRef.current!.deleteSession(sessionId);
        dropSessionDrafts(sessionId);
        sessionListRevision.current++;
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        if (activeSessionIdRef.current === sessionId) {
          const next = sessionsRef.current.find((s) => !s.assistantTopicKind && s.workspaceId === activeWorkspaceId && s.id !== sessionId);
          if (next) {
            await selectSession(next.id);
          } else {
            switchActiveSessionId(null);
            const scene = activeWorkspace?.kind === "personal" ? "office" : "coding";
            setActiveScene(scene);
            setRightTab(resolveSceneMeta(scene, scenesRef.current).defaultRightTab);
            setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
            resetPendingDraftHarness();
            resetActiveSessionData();
          }
        }
        pushToast("已删除会话");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除会话失败";
        pushToast(msg, "error");
      }
    },
    [activeWorkspace, activeWorkspaceId, dropSessionDrafts, resetPendingDraftHarness, selectSession, pushToast, resetActiveSessionData]
  );

  /** 切换工作场景并持久化到当前会话 */
  const switchScene = useCallback(
    async (scene: SceneType) => {
      setActiveScene(scene);
      setRightTab(resolveSceneMeta(scene, scenesRef.current).defaultRightTab);
      if (activeSessionId) {
        try {
          const updated = await apiClient.updateSession(activeSessionId, { scene });
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        } catch (err) {
          const msg = err instanceof Error ? err.message : "切换会话场景失败";
          pushToast(msg, "error");
        }
      }
    },
    [activeSessionId, pushToast]
  );

  const browserPreferenceInFlight = useRef(new Set<string>());
  const [browserPreferenceSaves, setBrowserPreferenceSaves] = useState<string[]>([]);
  const setWorkBrowserPreference = useCallback(async (prefer: boolean) => {
    const id = activeSessionId;
    if (!id || browserPreferenceInFlight.current.has(id)) return;
    browserPreferenceInFlight.current.add(id);
    setBrowserPreferenceSaves((prev) => [...prev, id]);
    try {
      const updated = await apiClient.updateSession(id, { preferWorkBrowser: prefer });
      setSessions((prev) => prev.map((s) => s.id === id
        ? { ...s, preferWorkBrowser: updated.preferWorkBrowser === true } : s));
    } catch (error) {
      if (activeSessionIdRef.current === id) {
        pushToast(error instanceof Error ? error.message : "保存工作浏览器偏好失败", "error");
      }
    } finally {
      browserPreferenceInFlight.current.delete(id);
      setBrowserPreferenceSaves((prev) => prev.filter((item) => item !== id));
    }
  }, [activeSessionId, pushToast]);

  const agentKeepAliveInFlight = useRef(new Set<string>());
  const [agentKeepAliveSaves, setAgentKeepAliveSaves] = useState<string[]>([]);
  const setAgentKeepAlive = useCallback(async (keepAlive: boolean) => {
    const id = activeSessionId;
    if (!id || agentKeepAliveInFlight.current.has(id)) return;
    agentKeepAliveInFlight.current.add(id);
    setAgentKeepAliveSaves((prev) => [...prev, id]);
    try {
      const updated = await apiClient.updateSession(id, { agentKeepAlive: keepAlive });
      setSessions((prev) => prev.map((session) => session.id === id
        ? { ...session, agentKeepAlive: updated.agentKeepAlive === true } : session));
    } catch (error) {
      if (activeSessionIdRef.current === id) {
        pushToast(error instanceof Error ? error.message : "保存外部 Agent 常驻设置失败", "error");
      }
    } finally {
      agentKeepAliveInFlight.current.delete(id);
      setAgentKeepAliveSaves((prev) => prev.filter((item) => item !== id));
    }
  }, [activeSessionId, pushToast]);

  /** 切换当前会话权限模式并持久化（按会话生效，绝不污染全局默认） */
  const permissionSaves = useRef(new Set<string>());
  const switchPermissionMode = useCallback(
    async (mode: PermissionMode) => {
      if (activeSessionId !== activeSessionIdRef.current) return;
      if (activeSessionId && permissionSaves.current.has(activeSessionId)) return;
      const meta = resolvePermissionModeMeta(mode);
      if (activeSessionId) {
        try {
          permissionSaves.current.add(activeSessionId);
          const updated = await apiClient.updateSession(activeSessionId, { permissionMode: mode });
          if (updated.id !== activeSessionId) throw new Error("权限回执与目标会话不一致");
          setSessions(prev => prev.map(s => s.id === activeSessionId ? { ...s, permissionMode: updated.permissionMode } : s));
          if (activeSessionIdRef.current !== activeSessionId) return;
          setActivePermissionMode(normalizePermissionMode(updated.permissionMode));
          pushToast(
            mode === "full"
              ? "已为当前会话开启完整访问权限（非红线操作不再审批）"
              : `当前会话已切换为「${meta.shortLabel}」模式`
          );
        } catch (err) {
          if (activeSessionIdRef.current !== activeSessionId) return;
          const msg = err instanceof Error ? err.message : "切换会话权限模式失败";
          pushToast(msg, "error");
        } finally {
          permissionSaves.current.delete(activeSessionId);
        }
      } else {
        setActivePermissionMode(mode);
        pushToast(
          mode === "full"
            ? "已为即将创建的新对话开启完整访问权限（非红线操作不再审批）"
            : `已选择「${meta.shortLabel}」权限模式`
        );
      }
    },
    [activeSessionId, pushToast]
  );

  /** 新增自定义工作场景 */
  const createCustomScene = useCallback(
    async (input: CreateSceneInput): Promise<SceneConfig | null> => {
      try {
        const created = await apiClient.createScene(input);
        setScenes((prev) => {
          const next = [...prev, created];
          scenesRef.current = next;
          return next;
        });
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`已新增工作场景「${created.label}」`);
        return created;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "新增场景失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [chatEntries.length, pushToast]
  );

  /** 编辑工作场景配置（支持内置与自定义场景） */
  const updateSceneConfig = useCallback(
    async (id: string, patch: UpdateSceneInput): Promise<SceneConfig | null> => {
      try {
        const updated = await apiClient.updateScene(id, patch);
        setScenes((prev) => {
          const next = prev.map((s) => (s.id === updated.id ? updated : s));
          scenesRef.current = next;
          return next;
        });
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`已更新场景「${updated.label}」`);
        return updated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "更新场景配置失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [chatEntries.length, pushToast]
  );

  /** 删除自定义工作场景，并将绑定该场景的历史会话与 Skill 安全回退到默认编码场景 */
  const deleteCustomScene = useCallback(
    async (id: string): Promise<boolean> => {
      try {
        await apiClient.deleteScene(id);
        setScenes((prev) => {
          const next = prev.filter((s) => s.id !== id);
          scenesRef.current = next;
          return next;
        });

        // 将所有绑定该被删场景的会话持久化回退到默认编码场景，避免侧边栏与消息头显示悬空 ID
        const affectedSessions = sessionsRef.current.filter((s) => s.scene === id);
        if (affectedSessions.length > 0) {
          await Promise.allSettled(
            affectedSessions.map((s) => apiClient.updateSession(s.id, { scene: "coding" }))
          );
          setSessions((prev) => prev.map((s) => (s.scene === id ? { ...s, scene: "coding" } : s)));
        }

        const affectedSkills = skillsRef.current.filter((sk) => sk.scene === id);
        if (affectedSkills.length > 0) {
          await Promise.allSettled(
            affectedSkills.map((sk) => apiClient.updateSkillState(sk.id, { scene: "coding" }))
          );
          setSkills((prev) => prev.map((sk) => (sk.scene === id ? { ...sk, scene: "coding" } : sk)));
        }

        setChatEntries((prev) => prev.map((e) => (e.scene === id ? { ...e, scene: "coding" } : e)));

        if (activeScene === id) {
          setActiveScene("coding");
          setRightTab(resolveSceneMeta("coding", scenesRef.current).defaultRightTab);
        }
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(
          affectedSessions.length > 0
            ? `已删除自定义场景，并将 ${affectedSessions.length} 个关联会话回退为「编码工作」`
            : "已删除自定义场景"
        );
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除场景失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [activeScene, chatEntries.length, pushToast]
  );

  /** 保存新会话默认权限模式 */
  const saveAgentConfig = useCallback(
    async (input: Partial<AgentRuntimeConfig>): Promise<AgentRuntimeConfig | null> => {
      try {
        const saved = await apiClient.saveAgentConfig(input);
        const normalized: AgentRuntimeConfig = {
          ...saved,
          defaultPermissionMode: normalizeDefaultPermissionMode(saved.defaultPermissionMode),
          defaultHarnessId: normalizeDefaultHarnessId(saved.defaultHarnessId)
        };
        agentConfigRef.current = normalized;
        setAgentConfig(normalized);
        if (!activeSessionIdRef.current && input.defaultPermissionMode !== undefined) {
          setActivePermissionMode(normalized.defaultPermissionMode);
        }
        if (!activeSessionIdRef.current && input.defaultHarnessId !== undefined) {
          draftHarnessManualRef.current = false;
          const resolved = resolveDefaultHarnessId(normalized.defaultHarnessId, harnessesRef.current);
          draftHarnessIdRef.current = resolved;
          setDraftHarnessId(resolved);
        }
        if (input.defaultPermissionMode !== undefined) {
          const meta = resolvePermissionModeMeta(normalized.defaultPermissionMode);
          pushToast(`已将新会话默认权限模式设为「${meta.shortLabel}」`);
        } else if (input.defaultHarnessId !== undefined) {
          const label = resolveHarnessDisplayMeta(
            resolveDefaultHarnessId(normalized.defaultHarnessId, harnessesRef.current),
            harnessesRef.current
          ).shortLabel;
          pushToast(`已将新会话默认 Agent 设为「${label}」`);
        } else {
          pushToast("已保存 Agent 配置");
        }
        return normalized;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存 Agent 执行配置失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  const toggleSpaceCollapsed = useCallback((workspaceId: string) => {
    setCollapsedSpaces((prev) => ({ ...prev, [workspaceId]: !prev[workspaceId] }));
  }, []);

  /** 组件卸载时释放全部会话残留的本地 objectURL（会话切换不再清空草稿） */
  useEffect(() => {
    return () => {
      for (const list of Object.values(attachmentDraftsRef.current)) {
        revokeAttachmentPreviewUrls(list);
      }
      pendingAttachmentFilesRef.current.clear();
    };
  }, []);

  const addAttachmentsForKey = useCallback(
    (draftKey: string, list: DraftAttachment[]) => {
      if (list.length === 0) return;
      let exceeded = false;
      commitAttachmentDrafts((prev) => {
        const current = prev[draftKey] ?? EMPTY_ATTACHMENTS;
        const next = [...current];
        for (const item of list) {
          const duplicate = next.some(
            (existing) =>
              existing.id === item.id ||
              (item.kind === "file" && item.path && existing.kind === "file" && existing.path === item.path)
          );
          if (duplicate) continue;
          if (next.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
            exceeded = true;
            revokeAttachmentPreviewUrl(item.previewUrl);
            break;
          }
          next.push(item);
        }
        return { ...prev, [draftKey]: next };
      });
      if (exceeded) {
        pushToast(`最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`, "error");
      }
    },
    [commitAttachmentDrafts, pushToast]
  );

  const addAttachments = useCallback(
    (list: DraftAttachment[]) => {
      addAttachmentsForKey(draftKeyForSession(activeSessionIdRef.current), list);
    },
    [addAttachmentsForKey]
  );

  const updateAttachmentForKey = useCallback(
    (draftKey: string, id: string, patch: Partial<DraftAttachment>): boolean => {
      let touched = false;
      commitAttachmentDrafts((prev) => {
        const current = prev[draftKey];
        if (!current || current.length === 0) return prev;
        const next = current.map((item) => {
          if (item.id !== id) return item;
          touched = true;
          return { ...item, ...patch };
        });
        return touched ? { ...prev, [draftKey]: next } : prev;
      });
      return touched;
    },
    [commitAttachmentDrafts]
  );

  const updateAttachment = useCallback(
    (id: string, patch: Partial<DraftAttachment>) => {
      updateAttachmentForKey(draftKeyForSession(activeSessionIdRef.current), id, patch);
    },
    [updateAttachmentForKey]
  );

  const removeAttachmentForKey = useCallback(
    (draftKey: string, id: string) => {
      pendingAttachmentFilesRef.current.delete(id);
      commitAttachmentDrafts((prev) => {
        const current = prev[draftKey];
        if (!current || current.length === 0) return prev;
        const target = current.find((item) => item.id === id);
        if (target) {
          revokeAttachmentPreviewUrl(target.previewUrl);
        }
        const remaining = current.filter((item) => item.id !== id);
        if (remaining.length === 0) {
          const next = { ...prev };
          delete next[draftKey];
          return next;
        }
        return { ...prev, [draftKey]: remaining };
      });
    },
    [commitAttachmentDrafts]
  );

  const removeAttachment = useCallback(
    (id: string) => {
      removeAttachmentForKey(draftKeyForSession(activeSessionIdRef.current), id);
    },
    [removeAttachmentForKey]
  );

  /** 确保附件上传时已有活跃会话（并发调用共享同一创建 Promise，并在新建后同步迁移草稿） */
  const ensureSessionForAttachment = useCallback(async (): Promise<string | null> => {
    if (activeSessionIdRef.current) return activeSessionIdRef.current;
    if (ensuringSessionPromiseRef.current) {
      return ensuringSessionPromiseRef.current;
    }
    const promise = (async () => {
      try {
        const created = await createSession(
          activeWorkspaceId ?? undefined,
          activeScene,
          activePermissionMode
        );
        return created?.id ?? null;
      } finally {
        ensuringSessionPromiseRef.current = null;
      }
    })();
    ensuringSessionPromiseRef.current = promise;
    return promise;
  }, [activePermissionMode, activeScene, activeWorkspaceId, createSession]);

  /** 执行单个草稿附件的压缩、校验与 HTTP 上传（全程绑定捕获的 draftKey，切会话不串扰） */
  const uploadDraftFile = useCallback(
    async (
      localId: string,
      rawFile: File,
      isImage: boolean,
      initialDraftKey: string
    ): Promise<{ ok: boolean; attachmentId?: string; draftKey: string }> => {
      let draftKey = initialDraftKey;
      const hasDraftInKey = (key: string) =>
        (attachmentDraftsRef.current[key] ?? EMPTY_ATTACHMENTS).some((item) => item.id === localId);

      try {
        if (!pendingAttachmentFilesRef.current.has(localId)) return { ok: false, draftKey };
        const prepared = isImage ? await normalizeImageFile(rawFile) : rawFile;
        if (!pendingAttachmentFilesRef.current.has(localId)) return { ok: false, draftKey };
        const sizeCheck = validateAttachmentSize(prepared, isImage);
        if (!sizeCheck.ok) {
          const errMsg = sizeCheck.error ?? "附件体积超出上限";
          updateAttachmentForKey(draftKey, localId, {
            size: prepared.size,
            status: "failed",
            error: errMsg
          });
          pushToast(errMsg, "error");
          return { ok: false, draftKey };
        }

        let targetSessionId: string | null =
          draftKey !== NEW_SESSION_DRAFT_KEY ? draftKey : null;
        if (!targetSessionId) {
          targetSessionId = await ensureSessionForAttachment();
          if (targetSessionId) {
            draftKey = targetSessionId;
          }
        }
        if (!targetSessionId) {
          const errMsg = "无法创建会话以暂存附件，请检查 Runtime 连接";
          updateAttachmentForKey(draftKey, localId, { status: "failed", error: errMsg });
          pushToast(errMsg, "error");
          return { ok: false, draftKey };
        }

        const fileName = inferAttachmentName(prepared);
        const base64Data = await fileToBase64(prepared);

        // 上传前确认草稿未被用户移除
        if (!hasDraftInKey(draftKey)) {
          return { ok: false, draftKey };
        }

        const meta = await apiClient.uploadAttachment(targetSessionId, {
          fileName,
          mime: prepared.type || (isImage ? "image/png" : "application/octet-stream"),
          size: prepared.size,
          base64Data
        });

        // 上传返回后再次确认草稿未被移除
        if (!hasDraftInKey(draftKey)) {
          return { ok: false, draftKey };
        }

        pendingAttachmentFilesRef.current.delete(localId);
        const applied = updateAttachmentForKey(draftKey, localId, {
          id: meta.id,
          kind: meta.kind,
          name: meta.name,
          mime: meta.mime,
          size: meta.size,
          width: meta.width,
          height: meta.height,
          path: meta.path,
          status: "ready",
          error: undefined
        });
        if (!applied) return { ok: false, draftKey };
        return { ok: true, attachmentId: meta.id, draftKey };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : "附件上传失败";
        if (hasDraftInKey(draftKey)) {
          updateAttachmentForKey(draftKey, localId, { status: "failed", error: errMsg });
        }
        pushToast(errMsg, "error");
        return { ok: false, draftKey };
      }
    },
    [ensureSessionForAttachment, pushToast, updateAttachmentForKey]
  );

  /** 重试上传失败的附件 */
  const retryAttachment = useCallback(
    async (id: string) => {
      const draftKey = draftKeyForSession(activeSessionIdRef.current);
      const draft = (attachmentDraftsRef.current[draftKey] ?? EMPTY_ATTACHMENTS).find(
        (item) => item.id === id
      );
      const rawFile = pendingAttachmentFilesRef.current.get(id);
      if (!draft || !rawFile) {
        pushToast("原始文件已不可用，请重新添加该附件", "error");
        return;
      }
      updateAttachmentForKey(draftKey, id, { status: "uploading", error: undefined });
      await uploadDraftFile(id, rawFile, draft.kind === "image", draftKey);
    },
    [pushToast, updateAttachmentForKey, uploadDraftFile]
  );

  /** 采集文件列表（粘贴 / 拖拽 / 选择）：工作区内文档走相对路径零拷贝，图片与外部文件并发上传（最多 3 并发） */
  const enqueueAttachmentFiles = useCallback(
    async (files: File[]): Promise<import("./workbenchTypes").EnqueueAttachmentFilesResult> => {
      const capturedDraftKey = draftKeyForSession(activeSessionIdRef.current);
      if (files.length === 0) {
        return { draftKey: capturedDraftKey, readyIds: [], failedCount: 0, rejectedByLimit: 0, ok: false };
      }

      const existingDrafts = attachmentDraftsRef.current[capturedDraftKey] ?? EMPTY_ATTACHMENTS;
      const currentCount = existingDrafts.length;
      const remaining = MAX_ATTACHMENTS_PER_MESSAGE - currentCount;
      if (remaining <= 0) {
        pushToast(`最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`, "error");
        return {
          draftKey: capturedDraftKey,
          readyIds: [],
          failedCount: 0,
          rejectedByLimit: files.length,
          ok: false,
        };
      }

      let accepted = files;
      let rejectedByLimit = 0;
      if (files.length > remaining) {
        accepted = files.slice(0, remaining);
        rejectedByLimit = files.length - remaining;
        pushToast(`最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`, "error");
      }

      const workspaceRoot = activeWorkspace?.rootPath ?? null;
      const draftsToAdd: DraftAttachment[] = [];
      const directReadyIds: string[] = [];
      const uploadTasks: Array<{ localId: string; file: File; isImage: boolean }> = [];

      for (const file of accepted) {
        const isImg =
          isSupportedImage(file) ||
          (file.type ?? "").trim().toLowerCase().startsWith("image/");

        if (!isImg && workspaceRoot) {
          let absPath = "";
          if (typeof window.creaoneHost?.pathForFile === "function") {
            try {
              absPath = (await window.creaoneHost.pathForFile(file)) ?? "";
            } catch {
              absPath = "";
            }
          }
          if (!absPath) {
            const legacyPath = (file as File & { path?: string }).path;
            if (typeof legacyPath === "string") absPath = legacyPath;
          }
          const relative = resolveWorkspaceRelative(absPath, workspaceRoot);
          if (relative) {
            const latestExisting = attachmentDraftsRef.current[capturedDraftKey] ?? EMPTY_ATTACHMENTS;
            const existingMatch =
              latestExisting.find((a) => a.kind === "file" && a.path === relative) ??
              draftsToAdd.find((a) => a.kind === "file" && a.path === relative);
            if (!existingMatch) {
              const localId = createLocalAttachmentId("wsfile");
              draftsToAdd.push({
                id: localId,
                kind: "file",
                name: relative,
                path: relative,
                mime: file.type || "",
                size: file.size || 0,
                status: "ready"
              });
              directReadyIds.push(localId);
            } else if (existingMatch.status === "ready") {
              directReadyIds.push(existingMatch.id);
            }
            continue;
          }
        }

        const localId = createLocalAttachmentId(isImg ? "img" : "file");
        const displayName = inferAttachmentName(file);
        pendingAttachmentFilesRef.current.set(localId, file);
        draftsToAdd.push({
          id: localId,
          kind: isImg ? "image" : "file",
          name: displayName,
          mime: file.type || (isImg ? "image/png" : "application/octet-stream"),
          size: file.size || 0,
          status: "uploading"
        });
        uploadTasks.push({ localId, file, isImage: isImg });
      }

      if (draftsToAdd.length > 0) {
        addAttachmentsForKey(capturedDraftKey, draftsToAdd);
      }

      let finalDraftKey = capturedDraftKey;
      let failedCount = 0;
      const candidateReadyIds = [...directReadyIds];

      if (uploadTasks.length > 0) {
        const maxConcurrency = 3;
        let cursor = 0;
        const workers = Array.from(
          { length: Math.min(maxConcurrency, uploadTasks.length) },
          async () => {
            while (cursor < uploadTasks.length) {
              const task = uploadTasks[cursor];
              cursor += 1;
              const outcome = await uploadDraftFile(task.localId, task.file, task.isImage, capturedDraftKey);
              finalDraftKey = outcome.draftKey;
              if (outcome.ok && outcome.attachmentId) {
                candidateReadyIds.push(outcome.attachmentId);
              } else {
                failedCount += 1;
              }
            }
          }
        );
        await Promise.all(workers);
      }

      // 核实最终草稿键上确实处于 ready 状态的附件 ID，避免上传期间被用户移除仍被判定为成功。
      const finalDrafts = attachmentDraftsRef.current[finalDraftKey] ?? EMPTY_ATTACHMENTS;
      const readySet = new Set(
        finalDrafts.filter((item) => item.status === "ready").map((item) => item.id),
      );
      const readyIds = [...new Set(candidateReadyIds)].filter((id) => readySet.has(id));
      const ok = readyIds.length > 0 && failedCount === 0 && rejectedByLimit === 0;
      return {
        draftKey: finalDraftKey,
        readyIds,
        failedCount,
        rejectedByLimit,
        ok,
      };
    },
    [activeWorkspace?.rootPath, addAttachmentsForKey, pushToast, uploadDraftFile]
  );

  /**
   * H03 / P1：独立上传附件供历史消息编辑副本使用，绝不读写普通草稿附件列表或持久化存储。
   * 发起前锁定 sessionId 并同步插入 uploading 占位项，异步每步核对 isItemActive 防止切会话或重开编辑时串归属。
   */
  const uploadStandaloneAttachmentFiles = useCallback(
    async (
      files: File[],
      options: import("./workbenchTypes").StandaloneUploadOptions,
    ): Promise<import("./workbenchTypes").StandaloneUploadResult> => {
      if (files.length === 0) {
        return { readyIds: [], failedCount: 0, discardedCount: 0, rejectedByLimit: 0 };
      }
      const remaining = MAX_ATTACHMENTS_PER_MESSAGE - Math.max(0, options.existingCount);
      if (remaining <= 0) {
        pushToast(`最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`, "error");
        return { readyIds: [], failedCount: 0, discardedCount: 0, rejectedByLimit: files.length };
      }
      const accepted = files.length > remaining ? files.slice(0, remaining) : files;
      const rejectedByLimit = Math.max(0, files.length - remaining);
      if (rejectedByLimit > 0) {
        pushToast(`最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`, "error");
      }

      const capturedSessionId = options.sessionId;
      const workspaceRoot = activeWorkspace?.rootPath ?? null;
      const placeholders: DraftAttachment[] = [];
      const uploadTasks: Array<{ localId: string; file: File; isImage: boolean; displayName: string }> = [];
      const readyIds: string[] = [];

      for (const file of accepted) {
        const isImg =
          isSupportedImage(file) ||
          (file.type ?? "").trim().toLowerCase().startsWith("image/");
        if (!isImg && workspaceRoot) {
          let absPath = "";
          if (typeof window.creaoneHost?.pathForFile === "function") {
            try {
              absPath = (await window.creaoneHost.pathForFile(file)) ?? "";
            } catch {
              absPath = "";
            }
          }
          if (!absPath) {
            const legacyPath = (file as File & { path?: string }).path;
            if (typeof legacyPath === "string") absPath = legacyPath;
          }
          const relative = resolveWorkspaceRelative(absPath, workspaceRoot);
          if (relative) {
            const localId = createLocalAttachmentId("wsfile");
            placeholders.push({
              id: localId,
              kind: "file",
              name: relative,
              path: relative,
              mime: file.type || "",
              size: file.size || 0,
              status: "ready",
            });
            readyIds.push(localId);
            continue;
          }
        }
        const localId = createLocalAttachmentId(isImg ? "img" : "file");
        const displayName = inferAttachmentName(file);
        placeholders.push({
          id: localId,
          kind: isImg ? "image" : "file",
          name: displayName,
          mime: file.type || (isImg ? "image/png" : "application/octet-stream"),
          size: file.size || 0,
          status: "uploading",
        });
        uploadTasks.push({ localId, file, isImage: isImg, displayName });
      }

      // 在发起任何上传请求前立即同步插入直引项与 uploading 占位项，阻断提前发送。
      if (placeholders.length > 0) {
        options.onPlaceholdersAdded(placeholders);
      }

      let failedCount = 0;
      let discardedCount = 0;
      if (uploadTasks.length > 0) {
        const maxConcurrency = 3;
        let cursor = 0;
        const workers = Array.from(
          { length: Math.min(maxConcurrency, uploadTasks.length) },
          async () => {
            while (cursor < uploadTasks.length) {
              const task = uploadTasks[cursor];
              cursor += 1;
              if (!options.isItemActive(task.localId)) {
                discardedCount += 1;
                continue;
              }
              try {
                const prepared = task.isImage ? await normalizeImageFile(task.file) : task.file;
                if (!options.isItemActive(task.localId)) {
                  discardedCount += 1;
                  continue;
                }
                const sizeCheck = validateAttachmentSize(prepared, task.isImage);
                if (!sizeCheck.ok) {
                  const errMsg = sizeCheck.error ?? "附件体积超出上限";
                  const applied = options.onItemSettled(task.localId, {
                    size: prepared.size,
                    status: "failed",
                    error: errMsg,
                  });
                  if (applied) {
                    failedCount += 1;
                    pushToast(errMsg, "error");
                  } else {
                    discardedCount += 1;
                  }
                  continue;
                }
                const targetSessionId = capturedSessionId ?? (await ensureSessionForAttachment());
                if (!options.isItemActive(task.localId)) {
                  discardedCount += 1;
                  continue;
                }
                if (!targetSessionId) {
                  const errMsg = "无法创建会话以暂存附件，请检查 Runtime 连接";
                  const applied = options.onItemSettled(task.localId, { status: "failed", error: errMsg });
                  if (applied) {
                    failedCount += 1;
                    pushToast(errMsg, "error");
                  } else {
                    discardedCount += 1;
                  }
                  continue;
                }
                const base64Data = await fileToBase64(prepared);
                if (!options.isItemActive(task.localId)) {
                  discardedCount += 1;
                  continue;
                }
                const meta = await apiClient.uploadAttachment(targetSessionId, {
                  fileName: inferAttachmentName(prepared),
                  mime: prepared.type || (task.isImage ? "image/png" : "application/octet-stream"),
                  size: prepared.size,
                  base64Data,
                });
                if (!options.isItemActive(task.localId)) {
                  discardedCount += 1;
                  continue;
                }
                const applied = options.onItemSettled(task.localId, {
                  id: meta.id,
                  kind: meta.kind,
                  name: meta.name,
                  mime: meta.mime,
                  size: meta.size,
                  width: meta.width,
                  height: meta.height,
                  path: meta.path,
                  status: "ready",
                  error: undefined,
                });
                if (applied) {
                  readyIds.push(meta.id);
                } else {
                  discardedCount += 1;
                }
              } catch (err) {
                if (!options.isItemActive(task.localId)) {
                  discardedCount += 1;
                  continue;
                }
                const errMsg = err instanceof Error ? err.message : "附件上传失败";
                const applied = options.onItemSettled(task.localId, { status: "failed", error: errMsg });
                if (applied) {
                  failedCount += 1;
                  pushToast(errMsg, "error");
                } else {
                  discardedCount += 1;
                }
              }
            }
          },
        );
        await Promise.all(workers);
      }

      return { readyIds, failedCount, discardedCount, rejectedByLimit };
    },
    [activeWorkspace?.rootPath, ensureSessionForAttachment, pushToast],
  );

  /**
   * 向正在执行的轮次直接发送引导；内置引擎在下一个安全步骤注入，Codex 注入即送达，
   * Pi 先受理排队、送达后才写入对话记录，进度由状态条展示。
   */
  const sendGuidance = useCallback(
    async (
      rawContent: string,
      options?: {
        restoreTextOnFailure?: boolean;
        restoreText?: string;
        restoreQuotes?: readonly ComposerReplyQuote[];
      }
    ): Promise<GuidanceResult | null> => {
      const targetSessionId = activeSessionId;
      const targetTurnId = streamingTurnId;
      const content = rawContent.trim();
      const initialDraftKey = draftKeyForSession(targetSessionId);
      const restoreTextIfNeeded = () => {
        if (!options?.restoreTextOnFailure) return;
        composerTextStore.restore(initialDraftKey, {
          text: options.restoreText ?? (options.restoreQuotes?.length ? "" : content),
          quotes: options.restoreQuotes
        });
      };
      if (!targetSessionId || !targetTurnId || !content) {
        restoreTextIfNeeded();
        return null;
      }
      if (pendingApprovalsRef.current.length > 0 || approvalLoadStateRef.current !== "ready") {
        pushToast("请先处理当前待确认操作，确认完成前输入内容仅保留草稿", "info");
        restoreTextIfNeeded();
        return null;
      }
      if (hasActiveWorkflowRun(sessionWorkflows, targetSessionId)) {
        pushToast("当前会话存在活跃的多 Agent 闭环流水线，请先完成确认或中止", "error");
        restoreTextIfNeeded();
        return null;
      }
      const isAssistantTopic = Boolean(
        sessionsRef.current.find((s) => s.id === targetSessionId)?.assistantTopicKind ??
        (activeSession?.id === targetSessionId ? activeSession?.assistantTopicKind : undefined)
      );
      const modelParsed = parseModelKey(selectedModelKey);
      const currentHarness = activeHarness;
      const effectiveModelSource = currentHarness === "creaone-native" ? undefined : selectedHarnessModelSource;
      const effectiveModelId =
        currentHarness === "creaone-native"
          ? modelParsed?.modelId
          : effectiveModelSource === "default" ? undefined : selectedHarnessModelId || undefined;
      const effectiveProviderId =
        currentHarness === "creaone-native" ? modelParsed?.providerId : selectedHarnessProviderId || undefined;
      const input: Input<"guidance"> = sanitizeOutgoingEngineFields(isAssistantTopic, {
        turnId: targetTurnId,
        content,
        scene: activeScene,
        permissionMode: activePermissionMode,
        harnessId: currentHarness,
        reasoning: reasoningLevel,
        ...(effectiveProviderId ? { providerId: effectiveProviderId } : {}),
        ...(effectiveModelSource ? { modelSource: effectiveModelSource } : {}),
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        // 断线重试复用同一标识，运行时按真实进度更新记录；引擎不支持时直接拒绝，不静默排到下一轮。
        requestId: requestIdFor("guide", `${targetSessionId}\n${targetTurnId}\n${content}`),
        fallback: "reject"
      });
      try {
        const result = await apiClient.sendGuidance(targetSessionId, input);
        confirmRequest("guide");
        if (result.queue) applyQueue(result.queue);
        if (result.instruction && activeSessionIdRef.current === targetSessionId) {
          appendTurnInstruction(targetTurnId, result.instruction.id, result.instruction.content);
        }
        // 重试命中原记录时没有重复发送：如实提示原结果；原文已无处可取时放回输入框，由用户决定是否重新引导。
        if (result.replayed && result.operation) {
          const lost = replayedGuidanceOriginalLost(result, input.requestId ?? "");
          if (lost) restoreTextIfNeeded();
          pushToast(replayedGuidanceNotice(result.operation, lost), "info");
        }
        // 受理不等于送达：送达、未送达或无法确认的结果随后由状态条展示。
        void refreshTurnInput(targetSessionId);
        return result;
      } catch (error) {
        confirmRequest("guide", error);
        pushToast(error instanceof Error ? error.message : "引导本轮失败", "error");
        restoreTextIfNeeded();
        void refreshTurnInput(targetSessionId);
        return null;
      }
    },
    [
      activeHarnessInfo,
      activeHarness,
      activePermissionMode,
      activeScene,
      activeSessionId,
      appendTurnInstruction,
      applyQueue,
      confirmRequest,
      pushToast,
      reasoningLevel,
      refreshTurnInput,
      requestIdFor,
      selectedHarnessModelId,
      selectedHarnessModelSource,
      selectedHarnessProviderId,
      selectedModelKey,
      sessionWorkflows,
      streamingTurnId
    ]
  );

  /**
   * 登记停止当前轮并发送。请求标识在一次用户操作内保持不变：响应丢失时先按标识核对是否已登记，
   * 核对不到才恢复草稿并在下次提交相同内容时复用标识，保证同一次操作最多登记一条。
   */
  const stopAndSend = useCallback(
    async (
      rawContent: string,
      options?: {
        restoreTextOnFailure?: boolean;
        restoreText?: string;
        restoreQuotes?: readonly ComposerReplyQuote[];
      }
    ): Promise<boolean> => {
      const targetSessionId = activeSessionId;
      const targetTurnId = streamingTurnId;
      const content = rawContent.trim();
      const initialDraftKey = draftKeyForSession(targetSessionId);
      const restoreTextIfNeeded = () => {
        if (!options?.restoreTextOnFailure) return;
        const text = options.restoreText ?? (options.restoreQuotes?.length ? "" : content);
        const quotes = options.restoreQuotes ?? [];
        // 等待响应期间用户又写了内容：不覆盖新草稿，把原文接在后面，两者都保留。
        const current = composerTextStore.getText(initialDraftKey);
        const currentQuotes = composerTextStore.getQuotes(initialDraftKey);
        if (!current.trim() && !currentQuotes.length) {
          composerTextStore.restore(initialDraftKey, { text, quotes });
        } else if (current.trim() !== text) {
          composerTextStore.restore(initialDraftKey, {
            text: [current, text].filter(Boolean).join("\n\n"),
            quotes: [...currentQuotes, ...quotes]
          });
        }
      };
      if (loadingSessionDataRef.current
          || (activeSessionIdRef.current && approvalLoadStateRef.current !== "ready")) {
        restoreTextIfNeeded();
        pushToast("正在核对会话与审批状态，请稍候再发送", "info");
        return false;
      }
      const snapshot = turnInput?.sessionId === targetSessionId ? turnInput : null;
      if (!targetSessionId || targetSessionId !== activeSessionIdRef.current || !targetTurnId || !content || !snapshot) {
        restoreTextIfNeeded();
        return false;
      }
      const isAssistantTopic = Boolean(
        sessionsRef.current.find((s) => s.id === targetSessionId)?.assistantTopicKind ??
        (activeSession?.id === targetSessionId ? activeSession?.assistantTopicKind : undefined)
      );
      const modelParsed = parseModelKey(selectedModelKey);
      const currentHarness = activeHarness;
      const effectiveModelSource = currentHarness === "creaone-native" ? undefined : selectedHarnessModelSource;
      const effectiveModelId =
        currentHarness === "creaone-native"
          ? modelParsed?.modelId
          : effectiveModelSource === "default" ? undefined : selectedHarnessModelId || undefined;
      const effectiveProviderId =
        currentHarness === "creaone-native" ? modelParsed?.providerId : selectedHarnessProviderId || undefined;
      // 目标轮次与队列版本取自用户看到的那一份：期间有任何变化都不登记，原文留在输入框。
      const requestId = requestIdFor("stop", `${targetSessionId}\n${targetTurnId}\n${content}`);
      // 队列事件（如刚加入一条待发送）可能已推进 revision，但 turnInput 快照还没刷新；
      // 同一会话以本窗口已展示的最新队列版本为准，避免首次「停止当前轮并发送」被误判为 QUEUE_CHANGED。
      const expectedQueueRevision =
        queue?.sessionId === targetSessionId ? queue.revision : snapshot.queueRevision;
      try {
        const operation = await apiClient.stopAndSend(targetSessionId, {
          requestId,
          expectedTurnId: targetTurnId,
          expectedQueueRevision,
          input: sanitizeOutgoingEngineFields(isAssistantTopic, {
            content,
            scene: activeScene,
            permissionMode: activePermissionMode,
            harnessId: currentHarness,
            reasoning: reasoningLevel,
            ...(effectiveProviderId ? { providerId: effectiveProviderId } : {}),
            ...(effectiveModelSource ? { modelSource: effectiveModelSource } : {}),
            ...(effectiveModelId ? { modelId: effectiveModelId } : {})
          })
        }).catch(async (error: unknown) => {
          // 连接失败只说明没有收到响应：按标识核对，已登记就当作受理，避免再次提交造成重复。
          if (!(error instanceof ApiError) || error.status !== 0) throw error;
          const found = await apiClient.getTurnInputOperation(targetSessionId, requestId).catch(() => null);
          if (!found) throw error;
          return found;
        });
        confirmRequest("stop");
        // 停止请求已发出：界面按「正在停止」展示，直到旧轮收尾。
        if (activeSessionIdRef.current === targetSessionId && operation.state !== "blocked") {
          sessionTurnRuntimeRef.current!.markTurnStopping(targetSessionId, targetTurnId);
          setStoppingTurnId(targetTurnId);
        }
        void refreshTurnInput(targetSessionId);
        return true;
      } catch (error) {
        confirmRequest("stop", error);
        pushToast(error instanceof Error ? error.message : "停止当前轮并发送登记失败", "error");
        restoreTextIfNeeded();
        // 多数拒绝意味着状态已被别处改变（另一个窗口、队列或轮次变化），刷新后由状态条说明。
        void refreshTurnInput(targetSessionId);
        return false;
      }
    },
    [
      activeHarness, activePermissionMode, activeScene, activeSessionId, pushToast, reasoningLevel,
      queue,
      selectedHarnessModelId, selectedHarnessModelSource, selectedHarnessProviderId, selectedModelKey,
      streamingTurnId, turnInput, refreshTurnInput, requestIdFor, confirmRequest
    ]
  );

  /** 处理一条操作记录；撤回或放回输入框时原文回到草稿，输入框已有新内容时不覆盖。 */
  const resolveTurnInput = useCallback(
    async (requestId: string, revision: number, action: TurnInputAction): Promise<boolean> => {
      const sid = activeSessionId;
      if (!sid) return false;
      const draftKey = draftKeyForSession(sid);
      try {
        if (action === "restore") {
          // 引导未送达：原文放回输入框，随后确认结果。输入框已有内容时不覆盖，记录保留供复制。
          const recorded = turnInput?.operations.find(item => item.requestId === requestId && item.revision === revision);
          if (recorded?.content) {
            if (composerTextStore.getText(draftKey).trim()) {
              pushToast("输入框已有内容，这条原文保留在提示里，没有覆盖输入框", "info");
              return false;
            }
            composerTextStore.restore(draftKey, { text: recorded.content, quotes: [] });
          }
          action = "acknowledge";
        }
        const operation = await apiClient.resolveTurnInputOperation(sid, requestId, { revision, action });
        if (action === "cancel" && operation.content && !composerTextStore.getText(draftKey).trim()) {
          composerTextStore.restore(draftKey, { text: operation.content, quotes: [] });
        }
        void refreshTurnInput(sid);
        return true;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "处理失败，请刷新后查看最新进度", "error");
        void refreshTurnInput(sid);
        return false;
      }
    },
    [activeSessionId, pushToast, refreshTurnInput, turnInput]
  );

  /** 本条消息实际生效的自主协同模式：会话记住的选择优先，其次设置中的默认模式。 */
  const resolveSessionCollaborationMode = useCallback(
    (sessionId: string | null | undefined): CollaborationMode =>
      resolveComposerCollaborationMode(
        sessionId ? readCollaborationModes()[sessionId] : undefined,
        orchestrationProfile.autonomous?.defaultMode
      ),
    [orchestrationProfile]
  );

  /** 发送消息并触发 Agent Loop（按捕获会话键清空与回滚草稿，切会话互不串扰） */
  const sendMessage = useCallback(
    async (
      rawContent: string,
      options?: {
        restoreTextOnFailure?: boolean;
        restoreText?: string;
        restoreQuotes?: readonly ComposerReplyQuote[];
        queue?: boolean;
        /** 为 true 时作为独立快捷发送入口，不读取也不清空当前草稿的附件、已选技能与按需工具组，也不触发自由编排自动路由。 */
        isolated?: boolean;
        /** 仅在 isolated 为 true 时生效，用于重试等场景携带原轮次已校验可用的附件而不读取或修改当前草稿。 */
        attachments?: readonly DraftAttachment[];
        /** 仅在 isolated 为 true 时生效，用于重试等场景复用原轮次显式选择的技能。 */
        skillIds?: readonly string[];
        /** 仅在 isolated 为 true 时生效，用于异常重试时恢复原消息的引擎、模型、思考等级与场景配置。 */
        retryOverride?: {
          harnessId?: HarnessId;
          modelId?: string;
          providerId?: string;
          reasoning?: ReasoningLevel;
          scene?: SceneType;
        };
        /** 本条消息的自主协同模式；省略时取该会话记住的选择，其次取设置中的默认模式。 */
        collaborationMode?: CollaborationMode;
        /** 显式开启新逻辑任务账本（旧账本保留存档）。 */
        newTask?: boolean;
        /** 显式续接指定逻辑任务账本（仅限当前会话归属）。 */
        logicalTaskId?: string;
        /** 回复引用：发送稳定消息 ID，展示快照只用于乐观显示与失败重发。 */
        replyTo?: { messageId: string; role: "user" | "assistant" | "system"; excerpt: string };
      }
    ): Promise<boolean> => {
      const isolated = Boolean(options?.isolated);
      const initialDraftKey = draftKeyForSession(activeSessionId);
      const selectedSkillAtSend = isolated
        ? null
        : skillDraftFor(selectedSkillDraftsRef.current, initialDraftKey);
      const consumeSelectedSkill = (draftKey: string) => {
        if (!selectedSkillAtSend) return;
        commitSelectedSkillDrafts((prev) =>
          consumeSkillDraft(prev, draftKey, selectedSkillAtSend)
        );
      };
      const restoreTextIfNeeded = (targetKey: string) => {
        if (options?.restoreTextOnFailure) {
          composerTextStore.restore(targetKey, {
            text: options.restoreText ?? (options.restoreQuotes?.length ? "" : rawContent),
            quotes: options.restoreQuotes
          });
        }
      };

      if (activeSessionId !== activeSessionIdRef.current || (activeSessionId && !activeSession)) {
        restoreTextIfNeeded(initialDraftKey);
        pushToast("当前会话已变化，请核对后重新发送", "error");
        return false;
      }
      const currentDrafts = isolated
        ? [...(options?.attachments ?? EMPTY_ATTACHMENTS)]
        : [...(attachmentDraftsRef.current[initialDraftKey] ?? EMPTY_ATTACHMENTS)];
      const trimmedContent = rawContent.trim();
      if (loadingSessionDataRef.current
          || (activeSessionIdRef.current && approvalLoadStateRef.current !== "ready")) {
        pushToast("正在核对会话与审批状态，请稍候再发送", "info");
        restoreTextIfNeeded(initialDraftKey);
        return false;
      }
      // 普通待审批时输入内容仅作为草稿，禁止发送或排队绕过确认。
      if (pendingApprovalsRef.current.length > 0) {
        pushToast("请先处理当前待确认操作，确认完成前输入内容仅保留草稿", "info");
        restoreTextIfNeeded(initialDraftKey);
        return false;
      }

      if (currentDrafts.some((a) => a.status === "uploading")) {
        pushToast("附件正在上传，请稍候再发送", "info");
        restoreTextIfNeeded(initialDraftKey);
        return false;
      }
      if (currentDrafts.some((a) => a.status === "failed")) {
        pushToast("存在上传失败的附件，请先重试或移除", "error");
        restoreTextIfNeeded(initialDraftKey);
        return false;
      }
      if (!trimmedContent && currentDrafts.length === 0) {
        restoreTextIfNeeded(initialDraftKey);
        return false;
      }

      const initialIsAssistantTopic = Boolean(
        (activeSessionId ? sessionsRef.current.find((s) => s.id === activeSessionId)?.assistantTopicKind : undefined) ??
        (activeSession?.id === activeSessionId ? activeSession?.assistantTopicKind : undefined)
      );
      const currentHarness = activeSessionId
        ? activeHarness
        : resolvePendingDraftHarness();
      if (!initialIsAssistantTopic && currentHarness !== "creaone-native") {
        let effectiveConnections = agentModelConnections;
        let effectiveConnectionsLoaded = agentModelConnectionsLoaded;
        if (selectedHarnessModelSource === "creaone") {
          const latestConnections = await apiClient.listAgentModelConnections().catch(() => null);
          if (latestConnections) {
            effectiveConnections = latestConnections;
            effectiveConnectionsLoaded = true;
            setAgentModelConnections(latestConnections);
            setAgentModelConnectionsLoaded(true);
          } else {
            // 不能在发送前读取最新连接时，即使内存里有旧清单也不能据此放行；
            // 连接可能已删除或模型已被移出，保留草稿让用户稍后重试。
            effectiveConnectionsLoaded = false;
          }
        }
        const nativeMissing = selectedHarnessModelSource === "native" &&
          Boolean(selectedHarnessModelId) && activeHarnessInfo.models.length > 0 &&
          !activeHarnessInfo.models.some((model) => model.id === selectedHarnessModelId);
        const openCodeVersionReason = currentHarness === "opencode" &&
          selectedHarnessModelSource === "creaone" &&
          Boolean(activeHarnessInfo.version) &&
          !isSupportedOpenCodeSharedModelVersion(activeHarnessInfo.version)
          ? openCodeSharedModelVersionError(activeHarnessInfo.version)
          : null;
        const sharedReason = selectedHarnessModelSource === "creaone"
          ? openCodeVersionReason ?? sharedConnectionModelError(
            effectiveConnections,
            effectiveConnectionsLoaded,
            selectedHarnessProviderId,
            selectedHarnessModelId
          )
          : null;
        const sharedMissing = Boolean(sharedReason);
        if (nativeMissing || sharedMissing) {
          pushToast(
            nativeMissing
              ? `固定模型「${selectedHarnessModelId}」已不可用，请先重选模型`
              : sharedReason ?? "共享模型不可用，请先重选模型",
            "error"
          );
          restoreTextIfNeeded(initialDraftKey);
          return false;
        }
      }
      if (activeSessionId !== activeSessionIdRef.current) {
        restoreTextIfNeeded(initialDraftKey);
        return false;
      }
      let targetSessionId = activeSessionId;
      let effectiveDraftKey = initialDraftKey;
      if (!targetSessionId) {
        const created = await createSession(activeWorkspaceId ?? undefined, activeScene, activePermissionMode);
        if (!created) {
          restoreTextIfNeeded(initialDraftKey);
          return false;
        }
        targetSessionId = created.id;
        effectiveDraftKey = created.id;
        if (!isolated) {
          moveDraftsForNewSession(initialDraftKey, created.id);
        }
      }

      const content = trimmedContent || DEFAULT_ATTACHMENT_PROMPT;
      // 只在用户主动发送的纯文本任务上做本地规则初筛。附件、快捷重试/续跑、Worker 回复和运行报告不会触发另一次编排。
      // 普通消息未命中时继续原有发送流程，不增加模型分类调用。
      // 显式选择 Skill 时首版直接走普通会话，避免自动编排只拿文本、静默丢弃本轮已选技能。
      // 项目自由编排的自动匹配入口不核对 Bot 身份与权限，Bot 文本直接走会话路由。
      if (!isolated && !selectedSkillAtSend && trimmedContent && currentDrafts.length === 0) {
        const messageId = crypto.randomUUID();
        const trigger = await apiClient.checkDagTrigger(targetSessionId, messageId, content).catch(() => null);
        if (trigger && ["started", "already_claimed", "in_progress"].includes(trigger.action)) {
          consumeSelectedSkill(effectiveDraftKey);
          pushToast(trigger.action === "started" ? "已按匹配规则启动自由编排" : "这条任务已经进入自由编排，未重复启动", "info");
          return true;
        }
        if (trigger?.action === "confirm") {
          const choices = trigger.candidates.filter(candidate => candidate.mode === "recommend");
          let chosen = choices.length === 1 ? choices[0] : undefined;
          if (choices.length > 1) {
            const pickedId = await chooseOption({
              title: "选择自由编排模板",
              description: "检测到多个匹配的自由编排模板，选择一个运行；取消则按普通对话发送。",
              options: choices.map((candidate) => ({
                id: `${candidate.graphId}@${candidate.revision}`,
                label: `${candidate.name} v${candidate.revision}`,
                description: candidate.reason,
              })),
              cancelLabel: "发送普通对话",
            });
            chosen = choices.find((candidate) => `${candidate.graphId}@${candidate.revision}` === pickedId);
          }
          if (chosen && await confirmAction({
            title: `启动「${chosen.name}」v${chosen.revision}？`,
            description: `原因：${chosen.reason}\n\n确认后才会启动，图内人工确认和工具权限仍然有效。`,
            confirmLabel: "启动编排",
            cancelLabel: "发送普通对话",
          })) {
            const confirmed = await apiClient.confirmDagTrigger(
              targetSessionId, messageId, content, chosen.graphId, chosen.revision
            ).catch(() => null);
            if (confirmed) {
              consumeSelectedSkill(effectiveDraftKey);
              pushToast(confirmed.action === "started" ? "已启动确认的自由编排" : "已处理这条自由编排任务", "info");
              return true;
            }
          }
        }
      }
      if (hasActiveWorkflowRun(sessionWorkflows, targetSessionId) && !options?.queue) {
        pushToast("当前会话存在活跃的多 Agent 闭环流水线，请先完成确认或中止后再发送普通对话", "error");
        restoreTextIfNeeded(effectiveDraftKey);
        return false;
      }
      const isAssistantTopic = Boolean(
        sessionsRef.current.find((s) => s.id === targetSessionId)?.assistantTopicKind ??
        (activeSession?.id === targetSessionId ? activeSession?.assistantTopicKind : undefined)
      );
      if (!isAssistantTopic && currentHarness !== "creaone-native") {
        // 指纹未变时后端直接复用缓存；配置刚变化时在发送前完成一次轻量核对。
        await syncHarnessList();
      }
      const modelParsed = parseModelKey(selectedModelKey);
      const effectiveModelSource = currentHarness === "creaone-native" ? undefined : selectedHarnessModelSource;
      const effectiveModelId =
        currentHarness === "creaone-native"
          ? modelParsed?.modelId
          : effectiveModelSource === "default" ? undefined : selectedHarnessModelId || undefined;
      const effectiveProviderId =
        currentHarness === "creaone-native" ? modelParsed?.providerId : selectedHarnessProviderId || undefined;
      const attachmentInputs = draftsToAttachmentInputs(currentDrafts);
      if (currentDrafts.length > 0 && attachmentInputs.length === 0) {
        pushToast("附件尚未上传完成，请重试或重新添加", "error");
        restoreTextIfNeeded(effectiveDraftKey);
        return false;
      }
      const legacyFilePaths = currentDrafts
        .filter((a) => a.kind === "file" && Boolean(a.path))
        .map((a) => a.path as string);
      const optimisticAttachments: ChatAttachment[] = currentDrafts.map(
        ({ status: _status, error: _error, ...meta }) => meta
      );
      const skillIds = isolated
        ? (options?.skillIds?.length ? [...options.skillIds] : undefined)
        : (selectedSkillAtSend ? [selectedSkillAtSend] : undefined);
      const skillNames = skillIds
        ?.map((id) => skills.find((s) => s.id === id)?.name)
        .filter((name): name is string => Boolean(name));
      // 全局已启用的插件本来就会加载，不重复带上门；独立发送不消耗当前草稿的按需工具组。
      const toolGroups = isolated ? undefined : requestedToolGroups(pendingToolGroups, onDemandToolGroupOptions(plugins));

      // 乐观展示用户消息（发送成功前保留 previewUrl，失败时完整回滚草稿与预览）
      const optimisticId = `user-opt-${Date.now()}`;
      if (!options?.queue && activeSessionIdRef.current === targetSessionId) setChatEntries((prev) => [
        ...prev,
        {
          id: optimisticId,
          role: "user",
          content,
          attachments: optimisticAttachments.length > 0 ? optimisticAttachments : undefined,
          attachedFiles: legacyFilePaths.length > 0 ? legacyFilePaths : undefined,
          skillNames: skillNames?.length ? skillNames : undefined,
          skillIds,
          ...(options?.replyTo ? { replyTo: options.replyTo } : {}),
          toolCalls: [],
          approvals: [],
          createdAt: new Date().toISOString()
        }
      ]);
      if (!isolated) {
        commitAttachmentDrafts((prev) => {
          if (!(effectiveDraftKey in prev)) return prev;
          const next = { ...prev };
          delete next[effectiveDraftKey];
          return next;
        });
      }

      try {
        const override = isolated ? options?.retryOverride : undefined;
        const input = sanitizeOutgoingEngineFields(isAssistantTopic, {
          content,
          scene: override?.scene ?? activeScene,
          permissionMode: activePermissionMode,
          providerId: override?.providerId !== undefined ? override.providerId : effectiveProviderId,
          ...(override?.providerId ? { modelSource: "creaone" as const } : effectiveModelSource ? { modelSource: effectiveModelSource } : {}),
          modelId: override?.modelId !== undefined ? override.modelId : effectiveModelId,
          harnessId: override?.harnessId ?? currentHarness,
          skillIds,
          ...(toolGroups ? { toolGroups } : {}),
          reasoning: override?.reasoning ?? reasoningLevel,
          attachments: attachmentInputs.length > 0 ? attachmentInputs : undefined,
          collaborationMode: options?.collaborationMode ?? resolveSessionCollaborationMode(targetSessionId),
          ...(options?.newTask ? { newTask: true } : {}),
          ...(options?.logicalTaskId ? { logicalTaskId: options.logicalTaskId } : {}),
          ...(options?.replyTo ? { replyToMessageId: options.replyTo.messageId } : {})
        });
        const res = options?.queue ? null : await apiClient.sendMessage(targetSessionId, input);
        if (options?.queue) applyQueue(await apiClient.enqueue(targetSessionId, input));
        // 已受理或已排队：按需工具组只对这一次草稿发送生效，独立发送不清空草稿配置。
        if (!isolated) {
          setPendingToolGroups([]);
          consumeSelectedSkill(effectiveDraftKey);
        }
        // 输入框在提交时已清空，保留等待响应期间新写的内容。
        if (res && activeSessionIdRef.current === targetSessionId) {
          const turnRuntime = sessionTurnRuntimeRef.current!;
          const alreadyEnded = turnRuntime.isTurnEnded(targetSessionId, res.turnId);
          // 终态优先：HTTP 发送回执晚于结束事件时，不得把已结束轮次重新标回运行中。
          if (!alreadyEnded && turnRuntime.markTurnStarted(targetSessionId, res.turnId)) {
            setStreamingTurnId(res.turnId);
          }
          // 绑定 turnId 并切换为服务端附件 URL，随后释放草稿期本地 objectURL
          setChatEntries((prev) => {
            const hasConfirmedUserForTurn = prev.some(
              (e) => e.id !== optimisticId && e.role === "user" && e.turnId === res.turnId
            );
            const updated = hasConfirmedUserForTurn
              ? prev.filter((e) => e.id !== optimisticId)
              : prev.map((e) => {
                  if (e.id !== optimisticId) return e;
                  const settledAttachments = e.attachments?.map((att) =>
                    att.kind === "image" && isServerAttachmentId(att.id)
                      ? { ...att, previewUrl: undefined }
                      : att
                  );
                  return {
                    ...e,
                    turnId: res.turnId,
                    ...(settledAttachments ? { attachments: settledAttachments } : {})
                  };
                });
            if (alreadyEnded || updated.some((e) => e.turnId === res.turnId && e.role === "assistant")) {
              return updated;
            }
            return [
              ...updated,
              {
                id: `turn-${res.turnId}`,
                role: "assistant",
                turnId: res.turnId,
                content: "",
                ...(isAssistantTopic ? {} : { modelId: effectiveModelId, harnessId: currentHarness }),
                scene: activeScene,
                toolCalls: [],
                approvals: [],
                isStreaming: true
              }
            ];
          });
        }
        if (!isolated && currentDrafts.length > 0) {
          for (const item of currentDrafts) {
            pendingAttachmentFilesRef.current.delete(item.id);
          }
          revokeAttachmentPreviewUrls(currentDrafts);
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "发送消息失败";
        pushToast(msg, "error");
        // SSE 可能先于 HTTP 响应确认消息。只撤回尚未绑定轮次的本地消息。
        const current = activeSessionIdRef.current === targetSessionId;
        const accepted = current && chatEntriesRef.current.some((e) => e.id === optimisticId && e.turnId);
        if (!accepted) {
          if (current) setChatEntries((prev) => prev.filter((e) => e.id !== optimisticId || e.turnId));
          restoreTextIfNeeded(effectiveDraftKey);
          if (!isolated && currentDrafts.length > 0) {
            addAttachmentsForKey(effectiveDraftKey, currentDrafts);
          }
        } else if (accepted) {
          consumeSelectedSkill(effectiveDraftKey);
          if (!isolated && currentDrafts.length > 0) {
            revokeAttachmentPreviewUrls(currentDrafts);
          }
        }
        return false;
      }
    },
    [
      activeHarness,
      activeSessionId,
      activeWorkspaceId,
      activeScene,
      activePermissionMode,
      activeSession,
      addAttachmentsForKey,
      commitAttachmentDrafts,
      commitSelectedSkillDrafts,
      createSession,
      moveDraftsForNewSession,
      pushToast,
      reasoningLevel,
      resolvePendingDraftHarness,
      agentModelConnections,
      agentModelConnectionsLoaded,
      selectedHarnessModelId,
      selectedHarnessModelSource,
      selectedHarnessProviderId,
      selectedModelKey,
      pendingToolGroups,
      plugins,
      applyQueue,
      sessionWorkflows,
      skills,
      syncHarnessList,
      resolveSessionCollaborationMode
    ]
  );

  /** 主 Agent 提前退出且后台 Worker 全部落定后，由用户确认发起收口汇总；仍是普通消息，不自动派单。 */
  const summarizeBackgroundWorkers = useCallback(async (turnId: string): Promise<boolean> => {
    if (!activeSessionIdRef.current) return false;
    const entry = chatEntriesRef.current.find((e) => e.turnId === turnId && e.role === "assistant");
    if (!entry?.awaitingWorkers) return false;
    const tasks = sessionTasksRef.current.filter((t) => t.parentTurnId === turnId);
    if (tasks.some((t) => isAgentTaskActive(t.status))) {
      pushToast("仍有子 Agent 在后台运行，请等待其结束后再汇总", "info");
      return false;
    }
    // 带上任务 ID 与终态，主 Agent 才能按 ID 读取结果，并如实告知失败或被中止的任务。
    const lines = tasks.map((t) => `- ${t.role}：${resolveAgentTaskStatusMeta(t.status).label}（任务 ID ${t.id}）`);
    return sendMessage([BACKGROUND_SUMMARY_PROMPT, ...lines].join("\n"), { isolated: true });
  }, [pushToast, sendMessage]);

  /** 中断当前流式执行 */
  const abortGeneration = useCallback(async () => {
    if (!activeSessionId || !streamingTurnId || stoppingTurnId === streamingTurnId) return;
    const targetSessionId = activeSessionId;
    const targetTurnId = streamingTurnId;
    sessionTurnRuntimeRef.current!.markTurnStopping(targetSessionId, targetTurnId);
    setStoppingTurnId(targetTurnId);
    // 先写入已收到但还没应用到的增量，正在停止时继续保留流式态，直到后端确认旧轮收尾。
    streamBatchRef.current?.flush();
    try {
      // 带上正在展示的轮次：迟到的停止请求不会波及后来启动的轮次。
      const result = await apiClient.abortSession(targetSessionId, targetTurnId);
      if (!result.aborted) {
        sessionTurnRuntimeRef.current!.clearStopping(targetSessionId, targetTurnId);
        setStoppingTurnId((current) => current === targetTurnId ? null : current);
        pushToast("当前任务已收尾，无需重复停止");
        return;
      }
      pushToast("正在停止当前生成与工具执行，收尾完成后即可继续发送");
    } catch (err) {
      sessionTurnRuntimeRef.current!.clearStopping(targetSessionId, targetTurnId);
      setStoppingTurnId((current) => current === targetTurnId ? null : current);
      if (err instanceof ApiError && err.reason === "TURN_CHANGED") {
        pushToast("当前任务已收尾，无需重复停止");
        return;
      }
      const msg = err instanceof Error ? err.message : "中断请求失败";
      pushToast(msg, "error");
    }
  }, [activeSessionId, pushToast, stoppingTurnId, streamingTurnId]);

  /**
   * 主 Agent 已结束而后台 Worker 仍在运行：输入框的「停止」已随主轮结束消失，
   * 由后台运行提示栏的「停止全部」经整轮停止接口停止它们；结束后队列保持暂停，需手动继续。
   */
  const stopBackgroundWorkers = useCallback(async () => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || streamingTurnId || stoppingBackgroundWorkers) return;
    const turnId = resolveBackgroundStopTurnId(sessionTasksRef.current, true);
    if (!turnId) return;
    setStoppingBackgroundWorkers(true);
    try {
      // 带上后台任务所属的轮次：迟到的停止请求不会波及后来启动的轮次。
      const result = await apiClient.abortSession(sessionId, turnId);
      pushToast(result.aborted
        ? "正在停止全部后台子 Agent；结束后队列保持暂停，可手动继续"
        : "后台子 Agent 已全部结束，无需重复停止");
    } catch (err) {
      if (err instanceof ApiError && err.reason === "TURN_CHANGED") {
        pushToast("后台子 Agent 已全部结束，无需重复停止");
        return;
      }
      pushToast(err instanceof Error ? err.message : "停止后台任务失败", "error");
    } finally {
      if (activeSessionIdRef.current === sessionId) setStoppingBackgroundWorkers(false);
    }
  }, [pushToast, streamingTurnId, stoppingBackgroundWorkers]);

  /** 处理 L2/L3 风险审批（含 40401 失效自动收敛） */
  const resolveApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision, reason?: string) => {
      const originSessionId = activeSessionIdRef.current;
      if (!originSessionId || approvalLoadStateRef.current !== "ready") {
        pushToast("正在核对最新审批状态，请稍候再处理", "info");
        return null;
      }
      if (!markApprovalResolving(approvalId, true)) return null;
      uncertainApprovalIdsRef.current.delete(approvalId);
      setChatEntries((prev) => settleChatEntryApprovalSubmitting(prev, approvalId, true));
      try {
        const resolved = await apiClient.resolveApproval(approvalId, { decision, reason });
        if (activeSessionIdRef.current !== originSessionId) return null;
        markPendingApprovalsChanged();
        setPendingApprovals((prev) => removePendingApproval(prev, approvalId));
        markApprovalResolving(approvalId, false);
        setChatEntries((prev) =>
          reconcileChatEntryApprovalStatus(prev, approvalId, {
            status: resolved.decision,
            resolutionReason: resolved.reason,
            submitting: false,
            expired: false
          })
        );
        return resolved.decision;
      } catch (err) {
        if (activeSessionIdRef.current !== originSessionId) return null;
        if (isApprovalExpiredOrNotFoundError(err)) {
          markPendingApprovalsChanged();
          setPendingApprovals((prev) => removePendingApproval(prev, approvalId));
          setChatEntries((prev) =>
            reconcileChatEntryApprovalStatus(prev, approvalId, {
              status: "reject",
              submitting: false,
              expired: true
            })
          );
          pushToast("该审批已超时或已结束，已自动更新状态", "info");
          markApprovalResolving(approvalId, false);
          return "expired";
        } else if (isUncertainApprovalSubmitError(err)) {
          uncertainApprovalIdsRef.current.add(approvalId);
          // 立即进入核对状态：底部展示核对横幅与重新检查入口，并暂停其他审批提交、发送、排队和引导。
          // track.state 同步置为 loading，使后续重拉失败可以经 canMarkError 收敛到 error。
          approvalSnapshotRef.current!.beginLoad(originSessionId, { forceLoading: true });
          setApprovalLoadState("loading");
          setPendingApprovals(prev => prev.map(item =>
            item.approvalId === approvalId ? { ...item, submitting: true } : item
          ));
          pushToast("审批提交结果未确认，已暂停其他审批与发送并核对服务端状态", "info");
          scheduleApprovalResync(originSessionId, { immediate: true, resetBudget: true });
          return null;
        } else {
          const msg = err instanceof Error ? err.message : "提交审批结果失败";
          pushToast(msg, "error");
          markApprovalResolving(approvalId, false);
          setChatEntries((prev) => settleChatEntryApprovalSubmitting(prev, approvalId, false));
          return null;
        }
      } finally {
        if (activeSessionIdRef.current === originSessionId
            && !uncertainApprovalIdsRef.current.has(approvalId)) {
          markApprovalResolving(approvalId, false);
        }
      }
    },
    [markApprovalResolving, markPendingApprovalsChanged, pushToast, scheduleApprovalResync]
  );

  /** 调用后端辅助模型压缩当前会话历史并更新统计 */
  const compactCurrentSession = useCallback(async (): Promise<boolean> => {
    if (!activeSessionId) {
      pushToast("请先选择或发起一个会话", "error");
      return false;
    }
    if (streamingTurnId !== null) {
      pushToast("请先停止当前回复再压缩会话", "error");
      return false;
    }
    if (compactingSession) return false;

    setCompactingSession(true);
    try {
      const parsed = parseModelKey(selectedModelKey);
      const res = await apiClient.compactSession(
        activeSessionId,
        parsed ? { providerId: parsed.providerId, modelId: parsed.modelId } : undefined
      );
      setSessionStatsMap((prev) => ({
        ...prev,
        [res.sessionId]: res.stats
      }));
      setSessions((prev) =>
        prev.map((s) =>
          s.id === res.sessionId
            ? {
                ...s,
                summaryText: res.summaryText,
                compactedBeforeSeq: res.compactedBeforeSeq,
                stats: res.stats
              }
            : s
        )
      );
      if (activeSessionIdRef.current === res.sessionId) {
        setChatEntries((prev) => {
          if (
            prev.some(
              (e) =>
                e.type === "session_compacted" &&
                e.compactedBeforeSeq === res.compactedBeforeSeq
            )
          ) {
            return prev;
          }
          return [
            ...prev,
            {
              id: `compact-${res.compactedBeforeSeq}-${Date.now()}`,
              role: "system",
              type: "session_compacted",
              content: res.summaryText,
              compactedBeforeSeq: res.compactedBeforeSeq,
              compactedCount: res.compactedCount,
              contextTokensAfter: res.stats.lastContextTokens,
              toolCalls: [],
              approvals: [],
              createdAt: new Date().toISOString()
            }
          ];
        });
      }
      pushToast(
        `上下文已压缩：归档 ${res.compactedCount} 条历史消息，当前上下文约 ${res.stats.lastContextTokens} tok`
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "会话压缩失败";
      pushToast(msg, "error");
      return false;
    } finally {
      setCompactingSession(false);
    }
  }, [activeSessionId, compactingSession, pushToast, selectedModelKey, streamingTurnId]);

  /** 刷新上下文以应用变更（新建同空间会话激活新前缀缓存） */
  const refreshContextCache = useCallback(async () => {
    setCacheDirty(false);
    await createSession(activeWorkspaceId ?? undefined, activeScene);
    pushToast("已新建会话并启用最新技能与记忆前缀配置");
  }, [activeWorkspaceId, activeScene, createSession, pushToast]);

  /** 刷新当前会话快照列表 */
  const refreshSnapshots = useCallback(async () => {
    if (!activeSessionId) return;
    try {
      const list = await apiClient.listSnapshots(activeSessionId);
      if (activeSessionIdRef.current === activeSessionId) setSnapshots(list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "读取快照列表失败";
      pushToast(msg, "error");
    }
  }, [activeSessionId, pushToast]);

  /** 刷新当前会话 Git Checkpoint 列表 */
  const refreshCheckpoints = useCallback(async () => {
    if (!activeSessionId) return;
    try {
      const list = await apiClient.listCheckpoints(activeSessionId);
      setCheckpoints(list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "读取 Git Checkpoint 列表失败";
      pushToast(msg, "error");
    }
  }, [activeSessionId, pushToast]);

  /** 单文件快照撤销，处理 40901 外部修改冲突 */
  const revertSingleSnapshot = useCallback(
    async (
      snapshotId: string,
      force = false,
      confirmation?: FileConflictConfirmation,
    ): Promise<ConflictOperationResult> => {
      try {
        const result = await apiClient.revertSnapshot(snapshotId, force, confirmation);
        await refreshSnapshots();
        const preview = rollbackPreviewFromSkipped(result.skippedFiles);
        if (preview) {
          return { conflict: true, message: "文件已被外部修改，请先比较新内容再决定是否覆盖回滚。", preview };
        }
        if (result.skippedFiles?.length) {
          pushToast(skippedRevertToast(result.skippedFiles));
        } else if (result.reverted) {
          pushToast("已从写入前快照恢复文件");
        } else {
          pushToast("该快照此前已经回滚");
        }
        return {};
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40901 || err.status === 409)) {
          return { conflict: true, message: err.message, preview: fileConflictPreviewData(err.data) };
        }
        const msg = err instanceof Error ? err.message : "撤销快照失败";
        pushToast(msg, "error");
        return {};
      }
    },
    [pushToast, refreshSnapshots]
  );

  /** 整轮撤销（兼容快照与 Git Checkpoint），处理 40901 外部修改冲突 */
  const revertTurnSnapshots = useCallback(
    async (
      turnId: string,
      force = false,
      confirmation?: FileConflictConfirmation,
    ): Promise<ConflictOperationResult> => {
      if (!activeSessionId) return {};
      try {
        const result = await apiClient.revertTurn(activeSessionId, turnId, force, confirmation);
        await Promise.all([refreshSnapshots(), refreshCheckpoints()]);
        const preview = rollbackPreviewFromSkipped(result.skippedFiles);
        if (preview) {
          return {
            conflict: true,
            message: result.revertedFiles?.length
              ? `已回滚 ${result.revertedFiles.length} 个文件。其余文件已被外部修改，请比较后决定是否覆盖。`
              : "文件已被外部修改，请先比较新内容再决定是否覆盖回滚。",
            preview
          };
        }
        if (result.skippedFiles?.length) {
          pushToast(
            result.revertedFiles?.length
              ? `已回滚 ${result.revertedFiles.length} 个文件，${skippedRevertToast(result.skippedFiles)}`
              : skippedRevertToast(result.skippedFiles)
          );
        } else {
          pushToast(result.reverted ? "已整轮撤销本轮修改的文件" : "该轮次此前已经回滚");
        }
        return {};
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40901 || err.status === 409)) {
          return { conflict: true, message: err.message, preview: fileConflictPreviewData(err.data) };
        }
        const msg = err instanceof Error ? err.message : "整轮撤销失败";
        pushToast(msg, "error");
        return {};
      }
    },
    [activeSessionId, pushToast, refreshCheckpoints, refreshSnapshots]
  );

  /** 回滚 Git Checkpoint（支持单文件或整轮），处理 40901 冲突 */
  const revertCheckpoint = useCallback(
    async (
      checkpointId: string,
      filePath?: string,
      force = false,
      confirmation?: FileConflictConfirmation,
    ): Promise<ConflictOperationResult> => {
      if (!activeSessionId) return {};
      try {
        const result = await apiClient.revertCheckpoint(activeSessionId, checkpointId, {
          ...(filePath ? { filePath } : {}),
          force,
          ...(confirmation ? { confirmation } : {}),
        });
        await refreshCheckpoints();
        const preview = rollbackPreviewFromSkipped(result.skippedFiles);
        if (preview) {
          return {
            conflict: true,
            message: result.revertedFiles?.length
              ? `已回滚 ${result.revertedFiles.length} 个文件。其余文件已被外部修改，请比较后决定是否覆盖。`
              : "文件已被外部修改，请先比较新内容再决定是否覆盖回滚。",
            preview
          };
        }
        pushToast(result.skippedFiles?.length
          ? result.revertedFiles?.length
            ? `已回滚 ${result.revertedFiles.length} 个文件，${skippedRevertToast(result.skippedFiles)}`
            : skippedRevertToast(result.skippedFiles)
          : filePath ? `已回滚文件 ${filePath}` : result.partial
          ? `已回滚 ${result.revertedFiles?.length ?? 0} 个文件，${result.skippedFiles?.length ?? 0} 个文件已保留`
          : "已整轮回滚 Git Checkpoint 修改");
        return {};
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40901 || err.status === 409)) {
          return { conflict: true, message: err.message, preview: fileConflictPreviewData(err.data) };
        }
        const msg = err instanceof Error ? err.message : "回滚 Git Checkpoint 失败";
        pushToast(msg, "error");
        return {};
      }
    },
    [activeSessionId, pushToast, refreshCheckpoints]
  );

  /** 刷新当前会话多 Agent 派单任务列表 */
  const refreshSessionTasks = useCallback(async () => {
    if (!activeSessionId) return;
    try {
      const list = await apiClient.listSessionTasks(activeSessionId);
      setSessionTasks(list);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "读取协同任务列表失败";
      pushToast(msg, "error");
    }
  }, [activeSessionId, pushToast]);

  /** 中止运行中的多 Agent 子任务 */
  const cancelAgentTask = useCallback(
    async (taskId: string): Promise<boolean> => {
      if (!activeSessionId) return false;
      try {
        const res = await apiClient.cancelSessionTask(activeSessionId, taskId);
        setSessionTasks((prev) =>
          applyTaskCompleted(prev, {
            sessionId: activeSessionId,
            turnId: res.task.parentTurnId,
            task: res.task
          })
        );
        pushToast(formatCancelTaskFeedback(res.task, res.cancelled));
        return res.cancelled;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "中止协同任务失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [activeSessionId, pushToast]
  );

  /** 采纳合并 Worktree 任务改动到主工作区，透传 40901 文件冲突给确认弹窗 */
  const mergeAgentTask = useCallback(
    async (
      taskId: string,
      force = false,
      confirmation?: FileConflictConfirmation,
    ): Promise<ConflictOperationResult & { merged?: boolean }> => {
      if (!activeSessionId) return {};
      try {
        const res = await apiClient.mergeSessionTask(activeSessionId, taskId, {
          force,
          ...(confirmation ? { confirmation } : {}),
        });
        setSessionTasks((prev) =>
          applyTaskMerged(prev, {
            sessionId: activeSessionId,
            taskId,
            mergedFiles: res.mergedFiles,
            mergedFileStates: res.mergedFileStates,
            checkpointId: res.checkpointId,
            task: res.task
          })
        );
        if (res.checkpointId || res.mergedFiles.length > 0) {
          await refreshCheckpoints();
        }
        pushToast(`已将「${resolveAgentTaskRoleLabel(res.task.role)}」的 ${res.mergedFiles.length} 个文件改动合并到主工作区`);
        return { merged: res.merged };
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40901 || err.status === 409)) {
          return { conflict: true, message: err.message, preview: fileConflictPreviewData(err.data) };
        }
        const msg = err instanceof Error ? err.message : "合并 Worktree 改动失败";
        pushToast(msg, "error");
        return {};
      }
    },
    [activeSessionId, pushToast, refreshCheckpoints]
  );

  /** 丢弃 Worktree 任务改动并清理工作树 */
  const discardAgentTask = useCallback(
    async (taskId: string): Promise<boolean> => {
      if (!activeSessionId) return false;
      try {
        const res = await apiClient.discardSessionTask(activeSessionId, taskId);
        setSessionTasks((prev) =>
          applyTaskDiscarded(prev, {
            sessionId: activeSessionId,
            taskId,
            task: res.task
          })
        );
        pushToast(`已丢弃「${resolveAgentTaskRoleLabel(res.task.role)}」的 Worktree 改动并清理隔离工作树`);
        return res.discarded;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "丢弃 Worktree 改动失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [activeSessionId, pushToast]
  );

  /** 预览受管工作树里的试改；只读，失败时把原因交给对话框展示 */
  const previewTaskDraft = useCallback(
    async (taskId: string): Promise<DraftPreview> => {
      if (!activeSessionId) throw new Error("没有打开的会话");
      return apiClient.previewSessionTaskDraft(activeSessionId, taskId);
    },
    [activeSessionId]
  );

  /** 确认后把试改冻结为候选并刷新任务；错误不吞掉，对话框据 40901 提示重新预览 */
  const submitTaskDraft = useCallback(
    async (taskId: string, input: DraftSubmitInput): Promise<DraftSubmitResult> => {
      if (!activeSessionId) throw new Error("没有打开的会话");
      const res = await apiClient.submitSessionTaskDraft(activeSessionId, taskId, input);
      setSessionTasks((prev) => upsertAgentTask(prev, res.task));
      pushToast(draftSubmitFeedback(res));
      return res;
    },
    [activeSessionId, pushToast]
  );

  /* -------------------- 多 Agent Harness 控制面动作 -------------------- */

  /** 刷新引擎状态列表 */
  const refreshHarnesses = useCallback(async (): Promise<HarnessInfo[]> => {
    return loadHarnessList();
  }, [loadHarnessList]);

  /** 刷新内置 ACP 预设模板清单 */
  const refreshAcpPresets = useCallback(async (): Promise<AcpHarnessPreset[]> => {
    try {
      const list = await apiClient.listAcpPresets();
      if (list.length > 0) {
        setAcpPresets(list);
      }
      return list;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取 ACP 预设模板失败";
      pushToast(msg, "error");
      return [];
    }
  }, [pushToast]);

  /** 新增自定义本地 ACP 引擎（创建后立即同步引擎列表与状态） */
  const createAcpHarness = useCallback(
    async (input: CreateAcpHarnessInput): Promise<HarnessInfo | null> => {
      try {
        const created = await apiClient.createAcpHarness(input);
        const latestList = await apiClient.listHarnesses().catch(() => null);
        if (latestList && latestList.length > 0) {
          setHarnesses(latestList);
        } else {
          setHarnesses((prev) => {
            const exists = prev.some((h) => h.id === created.id);
            return exists ? prev.map((h) => (h.id === created.id ? created : h)) : [...prev, created];
          });
        }
        if (created.available && created.authenticated) {
          pushToast(
            `已添加 ACP 引擎「${created.name}」${created.version ? `（v${created.version}）` : ""}`
          );
        } else if (created.available) {
          pushToast(`已添加 ACP 引擎「${created.name}」，但尚未就绪：${created.reason || "请检查认证或参数"}`);
        } else {
          pushToast(`已添加 ACP 引擎「${created.name}」，当前未检测到命令：${created.reason || "请检查启动命令"}`);
        }
        return created;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "添加自定义 ACP 引擎失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 删除自定义本地 ACP 引擎并同步刷新列表与会话绑定 */
  const deleteAcpHarness = useCallback(
    async (id: HarnessId): Promise<boolean> => {
      try {
        const res = await apiClient.deleteAcpHarness(id);
        if (!res.deleted) {
          pushToast("未能删除该 ACP 引擎", "error");
          return false;
        }
        const revision = ++sessionListRevision.current;
        const [latestHarnesses, latestSessions] = await Promise.all([
          apiClient.listHarnesses().catch(() => null),
          apiClient.listSessions().catch(() => null)
        ]);
        if (latestHarnesses && latestHarnesses.length > 0) {
          setHarnesses(latestHarnesses);
        } else {
          setHarnesses((prev) => prev.filter((h) => h.id !== id));
        }
        if (latestSessions && revision === sessionListRevision.current) {
          setSessions(latestSessions);
          mergeSessionsStats(latestSessions);
        } else {
          // 离线兜底：将本地绑定该引擎的会话安全回退至 creaone-native
          setSessions((prev) =>
            prev.map((s) =>
              s.activeHarness === id ? { ...s, activeHarness: "creaone-native", activeModel: "" } : s
            )
          );
        }
        setDraftHarnessId((cur) => (cur === id ? "creaone-native" : cur));
        setHarnessModelsMap((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        pushToast("已删除自定义 ACP 引擎，相关空闲会话已回退为 CreaOne 内置");
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除自定义 ACP 引擎失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [mergeSessionsStats, pushToast]
  );

  /** 强制探测单个引擎 */
  const probeHarness = useCallback(
    async (id: HarnessId, options?: { silent?: boolean }): Promise<HarnessInfo | null> => {
      setProbingHarnessId(id);
      const name = harnessesRef.current.find((h) => h.id === id)?.name
        ?? resolveHarnessDisplayMeta(id, harnessesRef.current).name;
      try {
        const info = await apiClient.probeHarness(id);
        setHarnesses((prev) => {
          const exists = prev.some((h) => h.id === info.id);
          return exists ? prev.map((h) => (h.id === info.id ? info : h)) : [...prev, info];
        });
        if (options?.silent) {
          return info;
        }
        if (info.available && info.authenticated) {
          pushToast(`${info.name} 检测就绪${info.version ? `（v${info.version}）` : ""}`);
        } else if (info.available) {
          pushToast(`${info.name} 已检测到 CLI，但尚未登录认证：${info.reason || "请先完成登录"}`, "info");
        } else {
          pushToast(`${info.name} 不可用：${info.reason || "未找到可执行文件，请检查命令和路径"}`, "error");
        }
        return info;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "探测 Agent 引擎失败";
        if (!options?.silent) pushToast(`${name} 检测失败：${msg}`, "error");
        return null;
      } finally {
        setProbingHarnessId((cur) => (cur === id ? null : cur));
      }
    },
    [pushToast]
  );

  /** 检测外部 Agent 引擎版本更新（联网核对最新版本，仅提示不安装） */
  const checkHarnessUpdates = useCallback(
    async (): Promise<HarnessUpgradeInfo[] | null> => {
      try {
        const updates = await apiClient.checkHarnessUpdates();
        const fresh = await apiClient.listHarnesses();
        setHarnesses(fresh);
        return updates;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "检查 Agent 版本更新失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 一键安装外部 Agent 引擎（后端执行固定的 npm 全局安装命令），完成后刷新该引擎状态 */
  const installHarness = useCallback(
    async (id: HarnessId, upgrade = false): Promise<boolean> => {
      try {
        const res: HarnessInstallResponse = await apiClient.installHarness(id, upgrade);
        const harness = res.harness;
        if (harness) {
          setHarnesses((prev) => {
            const exists = prev.some((h) => h.id === harness.id);
            return exists ? prev.map((h) => (h.id === harness.id ? harness : h)) : [...prev, harness];
          });
        }
        if (upgrade) {
          pushToast(`${harness.name} 已升级到 v${harness.version}${harness.available ? "" : "，请重新检查连接"}`);
        } else if (harness?.id === "zcode" && res.result.installed) {
          pushToast("ZCode ACP 桥接已安装，CLI 需由官方渠道安装和更新");
        } else if ((harness?.id === "qoder" || harness?.id === "qoder-cn") && res.result.installed) {
          const login = harness.id === "qoder-cn" ? "qodercn login" : "qoder login";
          if (!harness.available) {
            pushToast(`${harness.name} 已安装，但暂时无法连接：${harness.reason || "请查看检测详情"}`, "error");
          } else {
            pushToast(harness.authenticated
              ? `${harness.name} 已安装并完成检测`
              : `${harness.name} 已安装，尚未登录；请在终端运行 ${login}`);
          }
        } else if (harness?.available) {
          pushToast(`${harness.name} 安装并检测就绪${harness.version ? `（v${harness.version}）` : ""}`);
        } else {
          pushToast(`${res.result.command} 已执行，但暂未检测到可执行文件；可稍后重新检测或手动指定路径`, "info");
        }
        return Boolean(res.result.installed);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "一键安装失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [pushToast]
  );

  /** 保存引擎配置（自定义路径与默认模型） */
  const updateHarnessConfig = useCallback(
    async (id: HarnessId, input: UpdateHarnessConfigInput): Promise<HarnessInfo | null> => {
      try {
        const updated = await apiClient.updateHarnessConfig(id, input);
        setHarnesses((prev) => {
          const exists = prev.some((h) => h.id === updated.id);
          return exists ? prev.map((h) => (h.id === updated.id ? updated : h)) : [...prev, updated];
        });
        pushToast(`已保存「${updated.name}」引擎配置`);
        return updated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存引擎配置失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 切换当前会话 Master 执行引擎（支持原子化携带模型与来源，失败不落盘、异步跨会话不污染） */
  const switchSessionHarness = useCallback(
    async (
      harnessId: HarnessId,
      modelId?: string,
      options?: SwitchSessionHarnessOptions
    ): Promise<boolean> => {
      if (streamingTurnId !== null) {
        pushToast("当前轮次正在执行中，请先停止生成后再切换引擎", "error");
        return false;
      }

      const originSessionId = activeSessionIdRef.current;
      const targetInfo = harnesses.find((h) => h.id === harnessId);
      const parsedNative =
        harnessId === "creaone-native" && options?.nativeModelKey
          ? parseModelKey(options.nativeModelKey)
          : parseModelKey(selectedModelKey);
      const currentKey = originSessionId ?? "__new_session__";
      const explicitRoute = harnessProvidersMap[harnessId]?.sessionId === currentKey
        ? harnessProvidersMap[harnessId] : undefined;
      const explicitModel = harnessModelsMap[harnessId]?.sessionId === currentKey
        ? harnessModelsMap[harnessId]?.modelId : undefined;
      const defaultFollowNative = [
        "claude-code",
        "codex",
        "opencode",
        "mimo-code",
        "omp",
        "deepseek-harness"
      ].includes(harnessId);
      const payload = resolveAtomicHarnessSwitchPayload({
        harnessId,
        modelId,
        options,
        parsedNative,
        explicitRoute,
        explicitModel,
        targetInfo,
        defaultFollowNative,
        resolveNativeDefaultModel: () => resolveHarnessEffectiveModel(targetInfo)
      });
      const resolvedModelSource = payload.modelSource;
      const resolvedProviderId = payload.providerId;
      const resolvedModelId = payload.modelId;

      if (!originSessionId) {
        draftHarnessManualRef.current = true;
        draftHarnessIdRef.current = harnessId;
        setDraftHarnessId(harnessId);
        if (harnessId === "creaone-native" && options?.nativeModelKey) {
          setSelectedModelKey(options.nativeModelKey);
        } else if (harnessId !== "creaone-native" && resolvedModelSource) {
          setHarnessModelsMap((prev) => ({
            ...prev,
            [harnessId]: { sessionId: currentKey, modelId: resolvedModelSource === "default" ? "" : resolvedModelId ?? "" }
          }));
          setHarnessProvidersMap((prev) => ({
            ...prev,
            [harnessId]: {
              sessionId: currentKey,
              providerId: resolvedModelSource === "creaone" ? resolvedProviderId ?? "" : "",
              modelSource: resolvedModelSource
            }
          }));
        }
        const label = resolveHarnessDisplayMeta(harnessId, harnesses).shortLabel;
        pushToast(`已选择执行引擎「${label}」，发送消息后生效`);
        return true;
      }

      setSwitchingHarness(true);
      try {
        const res = await apiClient.switchSessionHarness(originSessionId, payload);
        // 仅更新原会话记录本身，避免串写其他会话。
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        setSessionStatsMap(prev => ({ ...prev, [res.session.id]: res.session.stats }));
        // 异步返回时若用户已切换至其他会话，绝不覆写当前活跃会话的引擎/模型选择态。
        if (activeSessionIdRef.current !== originSessionId) {
          return true;
        }
        setDraftHarnessId(harnessId);
        if (harnessId === "creaone-native" && options?.nativeModelKey) {
          setSelectedModelKey(options.nativeModelKey);
        } else if (harnessId !== "creaone-native" && resolvedModelSource) {
          setHarnessModelsMap((prev) => ({
            ...prev,
            [harnessId]: { sessionId: currentKey, modelId: resolvedModelSource === "default" ? "" : resolvedModelId ?? "" }
          }));
          setHarnessProvidersMap((prev) => ({
            ...prev,
            [harnessId]: {
              sessionId: currentKey,
              providerId: resolvedModelSource === "creaone" ? resolvedProviderId ?? "" : "",
              modelSource: resolvedModelSource
            }
          }));
        }
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "切换会话引擎失败";
        pushToast(msg, "error");
        return false;
      } finally {
        setSwitchingHarness(false);
      }
    },
    [harnessModelsMap, harnessProvidersMap, harnesses, pushToast, selectedModelKey, setSelectedModelKey, streamingTurnId]
  );

  /** 刷新编排预设、全局配置、可视化图集合与引擎最新探测状态 */
  const refreshOrchestrationConfig = useCallback(async () => {
    try {
      const [presets, profile, harnessList, graphsState] = await Promise.all([
        apiClient.listOrchestrationPresets().catch(() => null),
        apiClient.getOrchestrationProfile().catch(() => null),
        apiClient.listHarnesses().catch(() => null),
        apiClient.listWorkflowGraphs().catch(() => null)
      ]);
      if (presets && presets.length > 0) {
        setOrchestrationPresets(presets);
      }
      if (profile) {
        setOrchestrationProfile(normalizeOrchestrationProfile(profile));
      }
      if (harnessList && harnessList.length > 0) {
        setHarnesses(harnessList);
      }
      if (graphsState && graphsState.graphs.length > 0) {
        setWorkflowGraphsState(graphsState);
      }
    } catch {
      // 刷新失败时保留现有缓存配置
    }
  }, []);

  /** 更新并持久化全局多 Agent 编排配置（同步刷新激活图文档） */
  const updateOrchestrationProfile = useCallback(
    async (patch: OrchestrationProfilePatch): Promise<OrchestrationProfile | null> => {
      try {
        const updated = await apiClient.patchOrchestrationProfile(patch);
        const normalized = normalizeOrchestrationProfile(updated);
        setOrchestrationProfile(normalized);
        const syncedGraphs = await apiClient.listWorkflowGraphs().catch(() => null);
        if (syncedGraphs && syncedGraphs.graphs.length > 0) {
          setWorkflowGraphsState(syncedGraphs);
        }
        pushToast("多 Agent 编排规则已保存");
        return normalized;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存多 Agent 编排规则失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 打开沉浸式编排指挥台并按需定位设计态/运行态、选中节点与流水线运行记录 */
  const openOrchestratorStudio = useCallback(
    (mode?: "design" | "runtime", nodeId?: string | null, runId?: string | null) => {
      setMainView("studio");
      if (mode) {
        setStudioMode(mode);
      } else if (hasActiveWorkflowRun(sessionWorkflows, activeSessionId)) {
        setStudioMode("runtime");
      }
      if (nodeId !== undefined) {
        setStudioSelectedNodeId(nodeId);
      }
      if (runId !== undefined) {
        setStudioSelectedRunId(runId);
      }
    },
    [activeSessionId, sessionWorkflows]
  );

  /** 关闭编排指挥台并返回对话工作台 */
  const closeOrchestratorStudio = useCallback(() => {
    setDagStudioOpen(false);
    setMainView("chat");
  }, []);

  /** 从主工作区直接进入自由流程图，不必先打开传统编排指挥台。 */
  const openDagStudio = useCallback((target: { runId?: string; nodeId?: string } | null = null) => {
    setDagStudioTarget(target ? { ...target, requestId: ++dagStudioRequestIdRef.current } : null);
    setMainView("studio");
    setDagStudioOpen(true);
  }, []);

  const closeDagStudio = useCallback(() => {
    setDagStudioOpen(false);
    setDagStudioTarget(null);
  }, []);

  /** 拉取最新可视化编排图列表与激活图 ID */
  const refreshWorkflowGraphs = useCallback(async (): Promise<WorkflowGraphsState | null> => {
    try {
      const next = await apiClient.listWorkflowGraphs();
      setWorkflowGraphsState(next);
      return next;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取编排拓扑图列表失败";
      pushToast(msg, "error");
      return null;
    }
  }, [pushToast]);

  /** 基于现有图或草稿创建新自定义编排图副本 */
  const createWorkflowGraph = useCallback(
    async (input: CreateWorkflowGraphInput): Promise<WorkflowGraphRecord | null> => {
      try {
        const created = await apiClient.createWorkflowGraph(input);
        const nextList = await apiClient.listWorkflowGraphs().catch(() => null);
        if (nextList && nextList.graphs.length > 0) {
          setWorkflowGraphsState(nextList);
        } else {
          setWorkflowGraphsState((prev) => ({
            activeGraphId: input.activate === false ? prev.activeGraphId : created.id,
            graphs: [...prev.graphs.filter((g) => g.id !== created.id), created]
          }));
        }
        pushToast(`已创建自定义编排图「${created.name}」`);
        return created;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "创建自定义编排图失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 更新编排图拓扑或节点属性（激活图自动双向同步编排配置） */
  const updateWorkflowGraph = useCallback(
    async (
      graphId: string,
      input: UpdateWorkflowGraphInput
    ): Promise<WorkflowGraphRecord | null> => {
      try {
        const updated = await apiClient.updateWorkflowGraph(graphId, input);
        setWorkflowGraphsState((prev) => ({
          activeGraphId: input.activate ? updated.id : prev.activeGraphId,
          graphs: prev.graphs.map((g) => (g.id === updated.id ? updated : g))
        }));
        const latestProfile = await apiClient.getOrchestrationProfile().catch(() => null);
        if (latestProfile) {
          setOrchestrationProfile(normalizeOrchestrationProfile(latestProfile));
        }
        pushToast(`已保存编排图「${updated.name}」并同步全局规则`);
        return updated;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存编排图失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 激活指定编排图并同步全局 4 角色与门禁配置 */
  const activateWorkflowGraph = useCallback(
    async (graphId: string): Promise<ActivateWorkflowGraphResult | null> => {
      try {
        const res = await apiClient.activateWorkflowGraph(graphId);
        setWorkflowGraphsState((prev) => ({
          activeGraphId: res.activeGraphId,
          graphs: prev.graphs.map((g) => (g.id === res.graph.id ? res.graph : g))
        }));
        setOrchestrationProfile(normalizeOrchestrationProfile(res.profile));
        pushToast(`已激活编排拓扑「${res.graph.name}」`);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "激活编排图失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 将内置编排图重置为标准 7 节点 10 边默认拓扑 */
  const resetWorkflowGraph = useCallback(
    async (graphId: string): Promise<WorkflowGraphRecord | null> => {
      try {
        const resetGraph = await apiClient.resetWorkflowGraph(graphId);
        setWorkflowGraphsState((prev) => ({
          ...prev,
          graphs: prev.graphs.map((g) => (g.id === resetGraph.id ? resetGraph : g))
        }));
        const latestProfile = await apiClient.getOrchestrationProfile().catch(() => null);
        if (latestProfile) {
          setOrchestrationProfile(normalizeOrchestrationProfile(latestProfile));
        }
        pushToast(`已将「${resetGraph.name}」恢复为默认标准拓扑`);
        return resetGraph;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "恢复默认拓扑失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 删除自定义编排图副本 */
  const deleteWorkflowGraph = useCallback(
    async (graphId: string): Promise<boolean> => {
      try {
        const deletingActive = workflowGraphsState.activeGraphId === graphId;
        const res = await apiClient.deleteWorkflowGraph(graphId);
        setWorkflowGraphsState((prev) => ({
          activeGraphId: res.activeGraphId,
          graphs: prev.graphs.filter((g) => g.id !== res.id)
        }));
        const [graphsList, latestProfile] = await Promise.all([
          apiClient.listWorkflowGraphs().catch(() => null),
          apiClient.getOrchestrationProfile().catch(() => null)
        ]);
        if (graphsList && graphsList.graphs.length > 0) {
          setWorkflowGraphsState(graphsList);
        }
        if (latestProfile) {
          setOrchestrationProfile(normalizeOrchestrationProfile(latestProfile));
        }
        pushToast(deletingActive ? "已删除副本，已切换到「统一实现」并同步角色配置" : "已删除自定义编排图");
        return res.deleted;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除编排图失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [pushToast, workflowGraphsState.activeGraphId]
  );

  /** 发起流水线前探测所涉角色引擎是否可用及已认证 */
  const preflightOrchestration = useCallback(
    async (input: OrchestrationPreflightInput = {}): Promise<OrchestrationPreflightResult | null> => {
      try {
        return await apiClient.preflightOrchestration(input);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "编排引擎就绪预检失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 在当前会话（或自动新建会话）发起多 Agent 闭环编排流水线 */
  const startWorkflow = useCallback(
    async (input: StartWorkflowInput): Promise<WorkflowRun | null> => {
      if (streamingTurnId !== null) {
        pushToast("当前会话正在流式执行中，请等待结束后再发起闭环编排", "error");
        return null;
      }
      if (hasActiveWorkflowRun(sessionWorkflows, activeSessionId)) {
        pushToast("当前会话已有活跃的闭环编排流水线，请等待或中止后再发起", "error");
        return null;
      }

      let targetSessionId = activeSessionId;
      if (!targetSessionId) {
        const created = await createSession(
          activeWorkspaceId ?? undefined,
          activeScene,
          activePermissionMode
        );
        if (!created) return null;
        targetSessionId = created.id;
      }

      try {
        const run = await apiClient.startWorkflow(targetSessionId, input);
        commitWorkflowRuns(targetSessionId, [run]);
        pushToast("已启动多 Agent 闭环编排流水线");
        return run;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "启动闭环编排流水线失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [
      activePermissionMode,
      activeScene,
      activeSessionId,
      activeWorkspaceId,
      commitWorkflowRuns,
      createSession,
      pushToast,
      sessionWorkflows,
      streamingTurnId
    ]
  );

  /** 当前会话有轮次、编排或待发项时，把下一次编排排到队尾，结束后自动启动。 */
  const queueWorkflow = useCallback(
    async (input: StartWorkflowInput): Promise<MessageQueue | null> => {
      let targetSessionId = activeSessionId;
      if (!targetSessionId) {
        const created = await createSession(
          activeWorkspaceId ?? undefined,
          activeScene,
          activePermissionMode
        );
        if (!created) return null;
        targetSessionId = created.id;
      }
      try {
        const next = await apiClient.enqueueWorkflow(targetSessionId, input);
        applyQueue(next);
        pushToast("已加入编排队列");
        return next;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "加入编排队列失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [
      activePermissionMode,
      activeScene,
      activeSessionId,
      activeWorkspaceId,
      applyQueue,
      createSession,
      pushToast
    ]
  );

  /** 单独重跑某阶段的编排流水线，可就地覆盖该阶段的引擎/模型/思考等级 */
  const retryWorkflowStage = useCallback(
    async (runId: string, role: string, input: WorkflowRetryStageInput): Promise<WorkflowRun | null> => {
      try {
        const { run, retryError } = await apiClient.retryWorkflowStage(runId, role, input);
        commitWorkflowRuns(run.sessionId, [run]);
        // 重跑失败不会改写运行原有的终态与失败原因，结果只能靠这里提示。
        if (retryError) pushToast(`重跑未完成，已保留原来的运行状态：${retryError}`, "error");
        else pushToast("已重跑该阶段");
        return run;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "重跑阶段失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [commitWorkflowRuns, pushToast]
  );

  /** 从当前进度继续流水线（重跑审测→返工→交付），是否继续由实际审测结论决定。 */
  const continueWorkflow = useCallback(
    async (runId: string): Promise<WorkflowRun | null> => {
      try {
        const run = await apiClient.continueWorkflow(runId);
        commitWorkflowRuns(run.sessionId, [run]);
        pushToast("已继续流水线（审测→返工→交付）");
        return run;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "继续流水线失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [commitWorkflowRuns, pushToast]
  );

  /** 恢复运行时退出中断的流水线，复用已完成阶段并重新执行必要确认 */
  const recoverWorkflow = useCallback(
    async (runId: string): Promise<WorkflowRun | null> => {
      try {
        const run = await apiClient.recoverWorkflow(runId);
        commitWorkflowRuns(run.sessionId, [run]);
        pushToast("已核对已完成阶段，正在从中断处恢复流水线");
        return run;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "恢复流水线失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [commitWorkflowRuns, pushToast]
  );

  /** 审批规划结果（确认继续、补充意见重规划或取消） */
  const approveWorkflow = useCallback(
    async (runId: string, input: ApproveWorkflowInput): Promise<WorkflowRun | null> => {
      try {
        const run = await apiClient.approveWorkflow(runId, input);
        commitWorkflowRuns(run.sessionId, [run]);
        if (input.decision === "approve") {
          pushToast("已确认规划方案，开始进入编码实现阶段");
        } else if (input.decision === "revise") {
          pushToast("已提交修改建议，正在重新规划");
        } else {
          pushToast("已取消本次编排流水线");
        }
        return run;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "提交规划审批操作失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [commitWorkflowRuns, pushToast]
  );

  /** 中止运行中或等待中的流水线并清理残留 Worktree */
  const abortWorkflow = useCallback(
    async (runId: string): Promise<boolean> => {
      try {
        const res = await apiClient.abortWorkflow(runId);
        commitWorkflowRuns(res.run.sessionId, [res.run]);
        pushToast(res.aborted ? "已中止编排流水线并清理临时 Worktree" : "流水线当前已结束");
        return res.aborted;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "中止编排流水线失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [commitWorkflowRuns, pushToast]
  );

  /** 导出流水线报告 Markdown 并触发浏览器本地下载（绝不写入目标业务仓库） */
  const exportWorkflowMarkdown = useCallback(
    async (runId: string): Promise<ExportWorkflowResult | null> => {
      try {
        const res = await apiClient.exportWorkflowMarkdown(runId);
        const downloaded = triggerMarkdownDownload(res.filename, res.markdown);
        if (downloaded) {
          pushToast(`已导出 Markdown 报告：${res.filename}`);
        } else {
          pushToast("当前环境不支持直接触发浏览器文件下载", "error");
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "导出流水线报告失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  const saveReview = useCallback(async (input: Input<"reviewEdit">) => {
    const sessionId = activeSession?.id;
    if (!sessionId || pendingReview.current || loadingSessionData) return false;
    setSavingReview(true);
    try {
      pendingReview.current = apiClient.editReview(sessionId, input);
      const saved = await pendingReview.current;
      if (activeSessionIdRef.current !== sessionId) return false;
      setReviewChecklists((prev) => prev.some((list) => list.checklistId === saved.checklistId)
        ? prev.map((list) => list.checklistId === saved.checklistId ? saved : list)
        : [...prev, saved]);
      return true;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "评审清单保存失败", "error");
      return false;
    } finally {
      pendingReview.current = null;
      setSavingReview(false);
    }
  }, [activeSession?.id, loadingSessionData, pushToast]);

  const toggleReviewItem = useCallback((index: number, itemId: string) => {
    const list = reviewChecklists[index];
    const item = list?.items.find((entry) => entry.id === itemId);
    if (list && item) {
      return saveReview({ op: "set", checklistId: list.checklistId, itemId, done: !item.done });
    }
    return Promise.resolve(false);
  }, [reviewChecklists, saveReview]);

  const addReviewItem = useCallback(
    (index: number, level: ReviewItemLevel, text: string) =>
      saveReview({ op: "add", checklistId: reviewChecklists[index]?.checklistId ?? null, level, text }),
    [reviewChecklists, saveReview]
  );

  /** 导出当前表格为格式化 Excel (.xlsx) */
  const exportExcelArtifact = useCallback(
    async (payload: ExportExcelInput): Promise<ExportArtifactResult | null> => {
      if (!activeSessionId) {
        pushToast("请先选择或发起一个会话再导出表格", "error");
        return null;
      }
      try {
        const res = await apiClient.exportExcelArtifact(activeSessionId, payload);
        if (activeSessionIdRef.current !== activeSessionId) return null;
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "导出 Excel 失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [activeSessionId, pushToast]
  );

  /** 导出当前评审清单为 Word (.docx) */
  const exportWordArtifact = useCallback(
    async (payload: ExportWordInput): Promise<ExportArtifactResult | null> => {
      if (!activeSessionId) {
        pushToast("请先选择或发起一个会话再导出文档", "error");
        return null;
      }
      try {
        const res = await apiClient.exportWordArtifact(activeSessionId, payload);
        if (activeSessionIdRef.current !== activeSessionId) return null;
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "导出 Word 报告失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [activeSessionId, pushToast]
  );

  /** 模型管理 */
  const upsertModel = useCallback(
    async (input: UpsertModelProviderInput): Promise<boolean> => {
      try {
        await apiClient.upsertModel(input);
        await loadGlobalConfigs(activeWorkspaceId);
        pushToast("模型配置已加密保存");
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存模型配置失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [activeWorkspaceId, loadGlobalConfigs, pushToast]
  );

  const setModelReasoning = useCallback(
    async (providerId: string, modelId: string, levels: ExplicitReasoningLevel[]): Promise<boolean> => {
      try {
        await apiClient.setModelReasoning(providerId, modelId, levels);
        await loadGlobalConfigs(activeWorkspaceId);
        pushToast(levels.length > 0 ? "已更新模型推理能力配置" : "已清除模型推理能力配置");
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "更新模型推理能力配置失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [activeWorkspaceId, loadGlobalConfigs, pushToast]
  );

  const deleteModel = useCallback(
    async (id: string) => {
      try {
        await apiClient.deleteModel(id);
        await loadGlobalConfigs(activeWorkspaceId);
        pushToast("已删除模型供应商");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除模型配置失败";
        pushToast(msg, "error");
      }
    },
    [activeWorkspaceId, loadGlobalConfigs, pushToast]
  );

  const testModel = useCallback(
    async (id: string, modelId?: string) => {
      try {
        const res = await apiClient.testModel(id, modelId);
        const summary = modelCheckSummary(res);
        if (summary.passed) {
          pushToast(`模型测试通过 (${res.latencyMs}ms)：连接可达、流式有效、工具调用有效；各客户端仍需单独确认`);
        } else {
          pushToast(`${modelCheckPhaseLabels[summary.phase]}未通过：${summary.result.error?.message ?? "原因无法归类"}`, "error");
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "模型测试失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 设置或清除单模型/供应商默认上下文窗口覆盖（tokens = 0 恢复自动） */
  const setModelContextWindowOverride = useCallback(
    async (
      providerId: string,
      modelId: string,
      tokens: number
    ): Promise<ModelContextWindowItem | null> => {
      try {
        const raw = await apiClient.setModelContextWindow({ providerId, modelId, tokens });
        const item =
          raw && typeof raw === "object" && "item" in raw
            ? ((raw as unknown as { item: ModelContextWindowItem }).item)
            : raw;
        if (item && typeof item.providerId === "string" && typeof item.modelId === "string") {
          setModelContextWindows((prev) => ({
            ...prev,
            [buildModelKey(item.providerId, item.modelId)]: item
          }));
          setModelContextWindowsLoaded(true);
        }
        if (tokens === 0 || modelId === "*") {
          await refreshModelContextWindows();
        }
        pushToast(tokens > 0 ? "已保存上下文窗口覆盖配置" : "已恢复自动解析上下文窗口");
        return item ?? null;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "更新上下文窗口配置失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast, refreshModelContextWindows]
  );

  const refreshAgentModelConnections = useCallback(async () => {
    const connections = await apiClient.listAgentModelConnections().catch(() => null);
    if (Array.isArray(connections)) {
      setAgentModelConnections(connections);
      setAgentModelConnectionsLoaded(true);
      return connections;
    }
    return null;
  }, []);

  const reloadModels = useCallback(async () => {
    const [modelList, connections] = await Promise.all([
      apiClient.listModels().catch(() => null),
      apiClient.listAgentModelConnections().catch(() => null),
    ]);
    if (modelList) setModels(modelList);
    if (Array.isArray(connections)) {
      setAgentModelConnections(connections);
      setAgentModelConnectionsLoaded(true);
    }
  }, []);

  /** 实时拉取可用模型 ID 列表（写入 v2 带 TTL 发现缓存并同步服务端权威窗口清单） */
  const discoverModels = useCallback(
    async (input: DiscoverModelsInput): Promise<DiscoverModelsResult | null> => {
      try {
        const res = await apiClient.discoverModels(input);
        const now = Date.now();
        const updates: Record<string, DiscoveredContextCacheEntryV2> = {};
        for (const item of res.models) {
          if (input.baseUrl && typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow) && item.contextWindow > 0) {
            const entry: DiscoveredContextCacheEntryV2 = {
              tokens: Math.round(item.contextWindow),
              at: now,
              baseUrl: input.baseUrl
            };
            updates[item.id] = entry;
            if (input.providerId) {
              updates[buildModelKey(input.providerId, item.id)] = entry;
            }
          }
        }
        if (Object.keys(updates).length > 0) {
          setDiscoveredContextCacheV2((prev) => {
            const next = { ...prev, ...updates };
            saveDiscoveredContextCacheV2(next);
            return next;
          });
        }
        void refreshModelContextWindows();
        if (res.models.length === 0) {
          pushToast("未从该接口获取到可用模型 ID", "info");
        } else {
          pushToast(`成功拉取 ${res.models.length} 个可用模型`);
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "拉取模型列表失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast, refreshModelContextWindows]
  );

  /** 探测本机 Magpie 网关状态与可用路由清单 */
  const refreshMagpieStatus = useCallback(
    async (silent = false, force = false): Promise<MagpieStatusData | null> => {
      try {
        const status = await apiClient.getMagpieStatus(force);
        setMagpieStatus(status);
        void refreshModelContextWindows();
        if (!silent && !status.refreshing) {
          if (status.online) {
            pushToast(`Magpie 在线：发现 ${status.models.length} 个模型/路由组`);
          } else {
            pushToast(status.error || "Magpie 网关当前未在线", "error");
          }
        }
        return status;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "探测 Magpie 状态失败";
        if (!silent) pushToast(msg, "error");
        return null;
      }
    },
    [pushToast, refreshModelContextWindows]
  );

  /** 一键同步 Magpie 选中的模型或路由组到 CreaOne */
  const syncMagpieModels = useCallback(
    async (input: SyncMagpieInput): Promise<boolean> => {
      try {
        const saved = await apiClient.syncMagpieModels(input);
        await loadGlobalConfigs(activeWorkspaceId);
        if (saved.models.length > 0 && (input.isDefault || !selectedModelKey)) {
          setSelectedModelKey(buildModelKey(saved.id, saved.models[0]));
        }
        pushToast(`已同步 ${saved.models.length} 个 Magpie 模型到 CreaOne`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "同步 Magpie 模型失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [activeWorkspaceId, loadGlobalConfigs, pushToast, selectedModelKey, setSelectedModelKey]
  );

  /** 新增或更新 MCP 服务 */
  const upsertMcpServer = useCallback(
    async (
      input: UpsertMcpServerInput,
      options?: { silent?: boolean }
    ): Promise<{ ok: boolean; error?: string }> => {
      try {
        const saved = await apiClient.upsertMcpServer(input);
        setMcpServers((prev) => {
          const exists = prev.some((s) => s.id === saved.id);
          return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev];
        });
        if (!options?.silent) pushToast(`已保存 MCP 服务「${saved.name}」`);
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存 MCP 服务失败";
        if (!options?.silent) pushToast(msg, "error");
        return { ok: false, error: msg };
      }
    },
    [pushToast]
  );

  /** 启停 MCP 服务 */
  const toggleMcpServer = useCallback(
    async (id: string, enabled: boolean) => {
      try {
        const updated = await apiClient.toggleMcpServer(id, enabled);
        setMcpServers((prev) => prev.map((s) => (s.id === id ? updated : s)));
        pushToast(`${enabled ? "已启用" : "已停用"} MCP 服务：${updated.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "切换 MCP 服务状态失败";
        pushToast(msg, "error");
      }
    },
    [pushToast]
  );

  /** 删除 MCP 服务 */
  const deleteMcpServer = useCallback(
    async (id: string) => {
      try {
        await apiClient.deleteMcpServer(id);
        setMcpServers((prev) => prev.filter((s) => s.id !== id));
        pushToast("已删除 MCP 服务");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除 MCP 服务失败";
        pushToast(msg, "error");
      }
    },
    [pushToast]
  );

  /** 测试 MCP 服务连接并拉取远端工具清单 */
  const testMcpServer = useCallback(
    async (id: string): Promise<TestMcpServerResult | null> => {
      try {
        const res = await apiClient.testMcpServer(id);
        // 测试后刷新列表以同步最新的 status / lastError / tools
        const list = await apiClient.listMcpServers().catch(() => null);
        if (list) setMcpServers(list);
        if (res.ok) {
          pushToast(`MCP 连接成功，发现 ${res.tools.length} 个远端工具`);
        } else {
          pushToast(res.error || "MCP 连接测试失败", "error");
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "测试 MCP 连接失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 插件变更后同步刷新 MCP 服务列表（对应后端 reconcileExtensions 级联变更） */
  const syncMcpServersList = useCallback(async () => {
    const mcpList = await apiClient.listMcpServers().catch(() => null);
    if (mcpList) {
      setMcpServers(mcpList);
    }
  }, []);

  /** 插件启停 */
  const togglePlugin = useCallback(
    async (id: string, enabled: boolean) => {
      try {
        const updated = await apiClient.togglePlugin(id, enabled);
        setPlugins((prev) => prev.map((p) => (p.id === id ? updated : p)));
        await syncMcpServersList();
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`${enabled ? "已启用" : "已停用"}插件：${updated.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "切换插件状态失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, pushToast, syncMcpServersList]
  );

  /** 上传并热安装本地 .zip 插件包 */
  const installPluginZip = useCallback(
    async (fileName: string, base64Data: string): Promise<boolean> => {
      try {
        const res = await apiClient.installPluginZip(fileName, base64Data);
        const [extData] = await Promise.all([
          apiClient.listExtensions().catch(() => null),
          syncMcpServersList()
        ]);
        if (extData) {
          setPlugins(extData.plugins);
          setSkills(extData.skills);
        } else {
          setPlugins((prev) => {
            const exists = prev.some((p) => p.id === res.plugin.id);
            return exists ? prev.map((p) => (p.id === res.plugin.id ? res.plugin : p)) : [...prev, res.plugin];
          });
        }
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`已安装插件「${res.plugin.name}」（导入 ${res.skillsAdded} 个 Skills）`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "安装 .zip 插件失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [chatEntries.length, pushToast, syncMcpServersList]
  );

  /** 热重载全量插件目录 */
  const reloadPlugins = useCallback(async () => {
    try {
      const extData = await apiClient.reloadPlugins();
      setPlugins(extData.plugins);
      setSkills(extData.skills);
      await syncMcpServersList();
      if (chatEntries.length > 0) setCacheDirty(true);
      const errCount = extData.plugins.filter((p) => p.status === "error" || Boolean(p.lastError)).length;
      if (errCount > 0) {
        pushToast(`已重载 ${extData.plugins.length} 个插件（其中 ${errCount} 个存在异常并已隔离）`);
      } else {
        pushToast(`插件热重载完成：共加载 ${extData.plugins.length} 个插件、${extData.skills.length} 个 Skills`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "热重载插件失败";
      pushToast(msg, "error");
    }
  }, [chatEntries.length, pushToast, syncMcpServersList]);

  /** 卸载非内置插件 */
  const deletePlugin = useCallback(
    async (id: string) => {
      try {
        await apiClient.deletePlugin(id);
        const [extData] = await Promise.all([
          apiClient.listExtensions().catch(() => null),
          syncMcpServersList()
        ]);
        if (extData) {
          setPlugins(extData.plugins);
          setSkills(extData.skills);
        } else {
          setPlugins((prev) => prev.filter((p) => p.id !== id));
          setSkills((prev) => prev.filter((s) => s.pluginId !== id));
        }
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast("已卸载插件及其关联扩展");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "卸载插件失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, pushToast, syncMcpServersList]
  );

  /** 刷新团队配置包订阅状态 */
  const refreshTeamBundleConfig = useCallback(async () => {
    try {
      const cfg = await apiClient.getTeamBundleConfig();
      setTeamBundleConfig(cfg);
    } catch {
      // 忽略静默查询错误
    }
  }, []);

  /** 导入本地 JSON 或 URL 订阅同步团队配置包（绝不覆盖本地已存 API Key） */
  const syncTeamBundle = useCallback(
    async (input: SyncTeamBundleInput): Promise<TeamBundleSyncResult | null> => {
      try {
        const res = await apiClient.syncTeamBundle(input);
        await loadGlobalConfigs(activeWorkspaceId);
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(
          `团队配置包「${res.teamName}」同步完成：模型 ${res.modelsMerged} · 插件 ${res.pluginsMerged} · 技能 ${res.skillsMerged} · MCP ${res.mcpsMerged}`
        );
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "同步团队配置包失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [activeWorkspaceId, chatEntries.length, loadGlobalConfigs, pushToast]
  );

  /** 新增或保存自定义 Skill */
  const upsertSkill = useCallback(
    async (input: UpsertSkillInput): Promise<boolean> => {
      try {
        await apiClient.upsertSkill(input);
        await loadGlobalConfigs(activeWorkspaceId);
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`已保存 Skill「${input.name}」`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存 Skill 失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [activeWorkspaceId, chatEntries.length, loadGlobalConfigs, pushToast]
  );

  /** 扫描本机已安装的 SKILL.md，并在扫描后刷新完整扩展列表以保留内置与自定义 Skills */
  const scanSkills = useCallback(
    async (workspaceId?: string): Promise<ScanSkillsResult | null> => {
      try {
        const outcome = await refreshSkillsAfterScan(
          () => apiClient.scanSkills(workspaceId ?? activeWorkspaceId ?? undefined),
          () => apiClient.listExtensions(),
          skillsRef.current
        );
        setSkills(outcome.skills);
        if (outcome.plugins) {
          setPlugins(outcome.plugins);
        }
        // 只清理本轮扫描前已知、现在被移除或停用的 Skill；其它工作空间的项目级选择不随本次扫描丢失。
        const scanned = new Set(outcome.skills.map((skill) => skill.id));
        const invalid = new Set(outcome.skills.filter((skill) => !skill.enabled).map((skill) => skill.id));
        for (const skill of skillsRef.current) {
          if (!scanned.has(skill.id)) invalid.add(skill.id);
        }
        commitSelectedSkillDrafts((prev) => removeSkillFromDrafts(prev, invalid));
        pushToast(
          `扫描完成：新增 ${outcome.scanResult.added} 个、更新 ${outcome.scanResult.updated} 个本机 Skill（默认未启用，可按需开启）`
        );
        return outcome.scanResult;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "扫描本机 Skills 失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [activeWorkspaceId, commitSelectedSkillDrafts, pushToast]
  );

  /** 切换单个 Skill 的启用状态 */
  const toggleSkill = useCallback(
    async (id: string, enabled: boolean) => {
      try {
        const updated = await apiClient.updateSkillState(id, { enabled });
        setSkills((prev) => prev.map((s) => (s.id === id ? updated : s)));
        if (!enabled) {
          commitSelectedSkillDrafts((prev) => removeSkillFromDrafts(prev, [id]));
        }
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`${enabled ? "已启用" : "已停用"} Skill：${updated.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "切换 Skill 状态失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, commitSelectedSkillDrafts, pushToast]
  );

  /** 修改单个 Skill 的默认绑定场景 */
  const updateSkillScene = useCallback(
    async (id: string, scene: SceneType) => {
      try {
        const updated = await apiClient.updateSkillState(id, { scene });
        setSkills((prev) => prev.map((s) => (s.id === id ? updated : s)));
        pushToast(`已更新 Skill「${updated.name}」场景为 ${resolveSceneMeta(scene, scenesRef.current).label}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "更新 Skill 场景失败";
        pushToast(msg, "error");
      }
    },
    [pushToast]
  );

  /** 切换单个 Skill 的常驻状态：常驻时在绑定场景中每轮加载正文，关闭后按需加载 */
  const updateSkillAlways = useCallback(
    async (id: string, always: boolean) => {
      try {
        const updated = await apiClient.updateSkillState(id, { always });
        setSkills((prev) => prev.map((s) => (s.id === id ? updated : s)));
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(always
          ? `Skill「${updated.name}」已设为常驻，所属场景每轮加载正文`
          : `Skill「${updated.name}」已改为按需加载`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "更新 Skill 加载方式失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, pushToast]
  );

  /** 新增两级记忆 */
  const createMemory = useCallback(
    async (input: CreateMemoryInput): Promise<boolean> => {
      try {
        const created = await apiClient.createMemory(input);
        setMemories((prev) => [created, ...prev]);
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`已记录${input.scope === "user" ? "个人全局" : "项目级"}记忆`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "新增记忆失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [chatEntries.length, pushToast]
  );

  /** 删除记忆 */
  const deleteMemory = useCallback(
    async (id: string) => {
      try {
        await apiClient.deleteMemory(id);
        setMemories((prev) => prev.filter((m) => m.id !== id));
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast("已删除记忆条目");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除记忆失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, pushToast]
  );

  /** 编辑、常驻或停用记忆；停用后不再注入上下文 */
  const updateMemory = useCallback(
    async (id: string, patch: MemoryPatch): Promise<boolean> => {
      try {
        const updated = await apiClient.updateMemory(id, patch);
        // 与运行时列表顺序保持一致：常驻优先，其余按最近更新排序。
        setMemories((prev) => [updated, ...prev.filter((item) => item.id !== id)]
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt)));
        if (chatEntries.length > 0) setCacheDirty(true);
        return true;
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "更新记忆失败", "error");
        return false;
      }
    },
    [chatEntries.length, pushToast]
  );

  /* -------------------- Wave 2：工作浏览器控制动作 -------------------- */

  /** 刷新当前会话工作浏览器状态 */
  const refreshBrowserState = useCallback(async (): Promise<BrowserSessionState | null> => {
    if (!activeSessionId) return null;
    try {
      const state = await apiClient.getBrowserState(activeSessionId);
      if (activeSessionIdRef.current === activeSessionId) {
        setBrowserState(state);
      }
      return state;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取工作浏览器状态失败";
      pushToast(msg, "error");
      return null;
    }
  }, [activeSessionId, pushToast]);

  /** 在当前会话工作浏览器中打开 URL（严格校验 http/https） */
  const openBrowserUrl = useCallback(
    async (rawUrl: string, mode?: BrowserMode): Promise<BrowserSessionState | null> => {
      const normalized = normalizeBrowserUrl(rawUrl);
      if (!normalized.ok) {
        pushToast(normalized.message, "error");
        return null;
      }

      let sid = activeSessionId;
      if (!sid) {
        const created = await createSession(activeWorkspaceId ?? undefined, activeScene);
        if (!created) return null;
        sid = created.id;
      }

      setBrowserBusy(true);
      try {
        const state = await apiClient.openBrowserUrl(sid, {
          url: normalized.url,
          mode
        });
        if (activeSessionIdRef.current === sid) {
          setBrowserState(state);
        }
        return state;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "打开网页失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setBrowserBusy(false);
      }
    },
    [activeScene, activeSessionId, activeWorkspaceId, createSession, pushToast]
  );

  /** 刷新工作浏览器观察（捕获高清截图、语义交互元素与新 observationId） */
  const observeBrowser = useCallback(
    async (mode?: BrowserMode): Promise<BrowserSessionState | null> => {
      let sid = activeSessionId;
      if (!sid) {
        const created = await createSession(activeWorkspaceId ?? undefined, activeScene);
        if (!created) return null;
        sid = created.id;
      }

      setBrowserBusy(true);
      try {
        const state = await apiClient.observeBrowser(sid, mode ? { mode } : {});
        if (activeSessionIdRef.current === sid) {
          setBrowserState(state);
        }
        return state;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "捕获工作浏览器观察失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setBrowserBusy(false);
      }
    },
    [activeScene, activeSessionId, activeWorkspaceId, createSession, pushToast]
  );

  /** 执行工作浏览器受控动作（拦截 stale_observation 过期错误并引导刷新观察） */
  const actBrowser = useCallback(
    async (input: ActBrowserInput): Promise<BrowserSessionState | null> => {
      if (!activeSessionId) {
        pushToast("请先选择或创建会话", "error");
        return null;
      }
      setBrowserBusy(true);
      try {
        const state = await apiClient.actBrowser(activeSessionId, input);
        if (activeSessionIdRef.current === activeSessionId) {
          setBrowserState(state);
        }
        return state;
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40902 || err.message.includes("stale_observation"))) {
          pushToast("页面观察已过期，请先点击「刷新观察」重新捕获后再操作", "error");
          void refreshBrowserState();
          return null;
        }
        const msg = err instanceof Error ? err.message : "执行浏览器操作失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setBrowserBusy(false);
      }
    },
    [activeSessionId, pushToast, refreshBrowserState]
  );

  /** 切换独立工作浏览器窗口显示/隐藏 */
  const toggleBrowserVisibility = useCallback(
    async (visible?: boolean): Promise<BrowserSessionState | null> => {
      if (!activeSessionId) {
        pushToast("请先选择或创建一个会话", "error");
        return null;
      }
      const targetVisible = typeof visible === "boolean" ? visible : !(browserState?.isVisible ?? false);
      setBrowserBusy(true);
      try {
        const state = await apiClient.setBrowserVisibility(activeSessionId, targetVisible);
        if (activeSessionIdRef.current === activeSessionId) {
          setBrowserState(state);
        }
        return state;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "切换工作浏览器窗口显示状态失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setBrowserBusy(false);
      }
    },
    [activeSessionId, browserState?.isVisible, pushToast]
  );

  /** 关闭当前网页窗口；持久化工作区保留 Cookie 与登录态 */
  const closeBrowserPage = useCallback(
    async (): Promise<BrowserSessionState | null> => {
      if (!activeSessionId) {
        pushToast("请先选择或创建一个会话", "error");
        return null;
      }
      setBrowserBusy(true);
      try {
        const state = await apiClient.closeBrowserPage(activeSessionId);
        if (activeSessionIdRef.current === activeSessionId) {
          setBrowserState(state);
        }
        pushToast(
          state.mode === "work"
            ? "已关闭网页并保留持久化登录态"
            : "已关闭临时网页并清理临时分区"
        );
        return state;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "关闭工作浏览器网页失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setBrowserBusy(false);
      }
    },
    [activeSessionId, pushToast]
  );

  /** 处置人工接管状态（交还给 Agent 或取消接管） */
  const resolveBrowserHandoff = useCallback(
    async (action: "resume" | "cancel"): Promise<BrowserSessionState | null> => {
      if (!activeSessionId) {
        pushToast("当前无激活会话", "error");
        return null;
      }
      setBrowserBusy(true);
      try {
        const state = await apiClient.resolveBrowserHandoff(activeSessionId, action);
        if (activeSessionIdRef.current === activeSessionId) {
          setBrowserState(state);
        }
        pushToast(
          action === "resume"
            ? "已交还工作浏览器给 Agent 继续执行"
            : "已取消本次人工接管请求"
        );
        return state;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "处理人工接管状态失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setBrowserBusy(false);
      }
    },
    [activeSessionId, pushToast]
  );

  /** 处置电脑操作人工接管状态（交还给 Agent 或取消接管） */
  const resolveDesktopHandoff = useCallback(
    async (action: "resume" | "cancel"): Promise<void> => {
      if (!activeSessionId || resolvingDesktopHandoff) return;
      setResolvingDesktopHandoff(true);
      try {
        const next = await apiClient.resolveDesktopHandoff(activeSessionId, action);
        if (activeSessionIdRef.current === activeSessionId) {
          setDesktopState(next);
        }
        pushToast(
          action === "resume"
            ? "已交还电脑操作给 Agent 继续执行"
            : "已取消本次电脑操作接管"
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "处理电脑操作接管失败";
        pushToast(msg, "error");
      } finally {
        setResolvingDesktopHandoff(false);
      }
    },
    [activeSessionId, pushToast, resolvingDesktopHandoff]
  );

  /** 撤销当前会话的真实电脑操作授权（同时释放桌面租约） */
  const revokeDesktopGrant = useCallback(async (): Promise<void> => {
    if (!activeSessionId || resolvingDesktopHandoff) return;
    setResolvingDesktopHandoff(true);
    try {
      const next = await apiClient.revokeDesktopGrant(activeSessionId);
      if (activeSessionIdRef.current === activeSessionId) {
        setDesktopState(next);
      }
      pushToast("已撤销本会话的电脑操作授权");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "撤销电脑操作授权失败";
      pushToast(msg, "error");
    } finally {
      setResolvingDesktopHandoff(false);
    }
  }, [activeSessionId, pushToast, resolvingDesktopHandoff]);

  /** 立即停止当前会话的真实电脑操作 */
  const stopDesktopSession = useCallback(async (): Promise<void> => {
    if (!activeSessionId || resolvingDesktopHandoff) return;
    setResolvingDesktopHandoff(true);
    try {
      const next = await apiClient.stopComputerUse(activeSessionId) as DesktopPublicState;
      if (activeSessionIdRef.current === activeSessionId && next && typeof next === "object" && "sessionId" in next) {
        setDesktopState(next);
      }
      pushToast("已停止当前会话的电脑操作");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "停止电脑操作失败";
      pushToast(msg, "error");
    } finally {
      setResolvingDesktopHandoff(false);
    }
  }, [activeSessionId, pushToast, resolvingDesktopHandoff]);

  /** 刷新电脑操作系统权限并同步当前会话状态；支持安全重启原生 helper。 */
  const refreshDesktopPermissions = useCallback(async (restartHelper = false) => {
    if (!activeSessionId) return null;
    try {
      const result = await apiClient.refreshComputerUsePermissions({ restartHelper, sessionId: activeSessionId });
      const latest = await apiClient.getDesktopState(activeSessionId);
      if (activeSessionIdRef.current === activeSessionId) {
        setDesktopState(latest);
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "检测系统权限失败";
      pushToast(msg, "error");
      return null;
    }
  }, [activeSessionId, pushToast]);

  /** 权限授权完成后继续当前任务：不要求用户重发提示词，但仍严格经过原有窗口绑定与审批。 */
  const continueAfterDesktopPermission = useCallback(async (): Promise<void> => {
    if (!activeSessionId) return;
    await sendMessage("我已完成系统权限授权，请继续执行我刚才的请求，并按正常流程请求窗口绑定与审批。");
  }, [activeSessionId, sendMessage]);

  /** 清空持久化工作区（persist:creaone-work）的登录态、Cookie 与本地缓存 */
  const clearWorkBrowserStorage = useCallback(async (): Promise<boolean> => {
    setBrowserBusy(true);
    try {
      const res = await apiClient.clearWorkBrowserStorage();
      if (res.cleared) {
        pushToast("已清空持久化工作区（persist:creaone-work）的登录态与缓存");
        if (activeSessionId) {
          void refreshBrowserState();
        }
      } else {
        pushToast("未清理任何工作区数据", "info");
      }
      return res.cleared;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "清空工作区登录态失败";
      pushToast(msg, "error");
      return false;
    } finally {
      setBrowserBusy(false);
    }
  }, [activeSessionId, pushToast, refreshBrowserState]);

  /* -------------------- Wave 2：轻量检查更新动作 -------------------- */

  const dismissUpdateBanner = useCallback(() => {
    const version = updateCheckResult?.latestVersion;
    if (!version) return;
    setDismissedUpdateVersion(version);
    try { localStorage.setItem("creaone.update.dismissedVersion", version); } catch { /* 无本地存储时本窗口仍生效。 */ }
  }, [updateCheckResult?.latestVersion]);
  const dismissUpdateRollback = useCallback(() => setUpdateRollbackBannerDismissed(true), []);

  /** 保存更新源与启动检查配置 */
  const saveUpdateConfig = useCallback(
    async (patch: UpdateConfigPatch): Promise<UpdateConfig | null> => {
      const prepared = normalizeUpdateFeedPatch(patch);
      if (!prepared.ok) {
        pushToast(prepared.message, "error");
        return null;
      }
      setSavingUpdateConfig(true);
      try {
        const saved = await apiClient.saveUpdateConfig(prepared.patch);
        setUpdateConfig(saved);
        pushToast("版本更新配置已保存");
        return saved;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存更新配置失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setSavingUpdateConfig(false);
      }
    },
    [pushToast]
  );

  /** 先让桌面宿主试注册快捷键，成功后才持久化；失败时保留原设置。 */
  const saveGlobalShortcut = useCallback(
    async (accelerator: string): Promise<DesktopConfig | null> => {
      setSavingGlobalShortcut(true);
      try {
        if (!window.creaoneHost) {
          pushToast("全局唤起快捷键仅在桌面端可用", "error");
          return null;
        }
        const validation = validateAppShortcutConfig(appShortcuts, {
          platform: osStyle,
          globalShortcut: accelerator
        });
        if (!validation.ok) {
          pushToast(validation.error, "error");
          return null;
        }
        const host = window.creaoneHost;
        // 系统注册成功而配置保存失败时回滚系统注册，避免本次运行与重启后的快捷键不一致。
        const change = await changeGlobalShortcut(accelerator, desktopConfig?.globalShortcut ?? "", {
          apply: async (value) => (await host.setGlobalShortcut(value)).ok,
          save: (value) => apiClient.saveDesktopConfig({ globalShortcut: value })
        });
        if (change.outcome === "rejected") {
          pushToast(accelerator ? `快捷键 ${accelerator} 无效或已被其它应用占用，已保留原设置` : "无法关闭全局快捷键", "error");
          return null;
        }
        if (change.outcome === "save_failed") {
          pushToast(
            change.rolledBack
              ? "快捷键设置未能保存，已恢复原来的快捷键"
              : "快捷键设置未能保存，且原快捷键恢复失败，重启应用后以设置中的为准",
            "error"
          );
          return null;
        }
        setDesktopConfig(change.config);
        pushToast(accelerator ? `全局唤起快捷键已设为 ${accelerator}` : "已关闭全局唤起快捷键");
        return change.config;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存全局快捷键失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setSavingGlobalShortcut(false);
      }
    },
    [pushToast, desktopConfig, appShortcuts, osStyle]
  );

  const saveAppShortcuts = useCallback(
    async (shortcuts: AppShortcutConfig): Promise<DesktopConfig | null> => {
      const validation = validateAppShortcutConfig(shortcuts, {
        platform: osStyle,
        globalShortcut: desktopConfig?.globalShortcut ?? "",
        existing: appShortcuts
      });
      if (!validation.ok) {
        pushToast(validation.error, "error");
        return null;
      }
      try {
        const saved = await apiClient.saveDesktopConfig({ appShortcuts: validation.value });
        setDesktopConfig(saved);
        pushToast("应用内快捷键设置已保存");
        return saved;
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "保存快捷键设置失败", "error");
        return null;
      }
    },
    [pushToast, desktopConfig, appShortcuts, osStyle]
  );

  /** 保存全局费用显示币种或汇率设置，立即同步所有展示入口。 */
  const saveCostDisplayConfig = useCallback(
    async (patch: import("../types/contract").CostDisplayConfigPatch) => {
      setSavingCostDisplay(true);
      try {
        const res = await apiClient.saveCostDisplayConfig(patch);
        setCostDisplayConfig(res.config);
        setExchangeRateStatus(res.exchangeRateStatus);
        setGlobalCostDisplayContext({
          displayCurrency: res.config.displayCurrency,
          rates: res.exchangeRateStatus.rates,
          rateStatus: res.exchangeRateStatus,
        });
        // 切换全局币种或手动汇率后，同步拉取当前活跃会话统计与用量账本，刷新后端按目标币种换算的费用投影。
        const currentSid = activeSessionIdRef.current;
        if (currentSid) {
          void apiClient.getSession(currentSid).then((refreshed) => {
            if (refreshed && activeSessionIdRef.current === currentSid) {
              setSessions((prev) => prev.map((s) => (s.id === currentSid ? { ...s, stats: refreshed.stats } : s)));
            }
          }).catch(() => { /* 忽略网络波动，前端已使用最新显示上下文 */ });
          void loadUsage(currentSid).catch(() => { /* 忽略网络波动，前端已使用最新显示上下文 */ });
        }
        if (patch.displayCurrency !== undefined) {
          pushToast(`已将费用显示币种切换为 ${res.config.displayCurrency}（原始定价与历史账本保持不变）`);
        } else {
          pushToast("已更新汇率配置");
        }
        return res.config;
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "保存币种设置失败", "error");
        return null;
      } finally {
        setSavingCostDisplay(false);
      }
    },
    [pushToast, loadUsage]
  );

  /** 手动刷新在线参考汇率缓存。 */
  const refreshExchangeRates = useCallback(async () => {
    setSavingCostDisplay(true);
    try {
      const res = await apiClient.refreshExchangeRates();
      setCostDisplayConfig(res.config);
      setExchangeRateStatus(res.exchangeRateStatus);
      setGlobalCostDisplayContext({
        displayCurrency: res.config.displayCurrency,
        rates: res.exchangeRateStatus.rates,
        rateStatus: res.exchangeRateStatus,
      });
      const currentSid = activeSessionIdRef.current;
      if (currentSid) {
        void apiClient.getSession(currentSid).then((refreshed) => {
          if (refreshed && activeSessionIdRef.current === currentSid) {
            setSessions((prev) => prev.map((s) => (s.id === currentSid ? { ...s, stats: refreshed.stats } : s)));
          }
        }).catch(() => { /* 忽略网络波动 */ });
        void loadUsage(currentSid).catch(() => { /* 忽略网络波动 */ });
      }
      if (res.exchangeRateStatus.unavailable) {
        pushToast(res.exchangeRateStatus.lastError || "暂未获取到有效参考汇率", "error");
      } else {
        pushToast("已刷新参考汇率");
      }
      return res.exchangeRateStatus;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "刷新汇率失败", "error");
      return null;
    } finally {
      setSavingCostDisplay(false);
    }
  }, [pushToast, loadUsage]);

  /** 保存托盘低内存策略；实际计时由桌面主进程在隐藏窗口时读取最新配置。 */
  const saveTrayLowMemory = useCallback(
    async (input: NonNullable<DesktopConfig["trayLowMemory"]>): Promise<DesktopConfig | null> => {
      setSavingTrayLowMemory(true);
      try {
        const saved = await apiClient.saveDesktopConfig({ trayLowMemory: input });
        setDesktopConfig(saved);
        pushToast(input.enabled
          ? `已启用托盘低内存，隐藏 ${input.delaySeconds >= 60 ? `${Math.round(input.delaySeconds / 60)} 分钟` : `${input.delaySeconds} 秒`}后释放界面`
          : "已关闭托盘低内存模式");
        return saved;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存托盘设置失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setSavingTrayLowMemory(false);
      }
    },
    [pushToast]
  );

  /** 检查应用版本更新（支持传入临时 feedUrl 与静默模式） */
  const checkAppUpdate = useCallback(
    async (options?: { feedUrl?: string; silent?: boolean }): Promise<UpdateCheckResult | null> => {
      const silent = Boolean(options?.silent);
      let normalizedFeedUrl: string | undefined;
      if (options?.feedUrl) {
        const normalized = normalizeBrowserUrl(options.feedUrl);
        if (!normalized.ok) {
          if (!silent) {
            setUpdateError(normalized.message);
            pushToast(normalized.message, "error");
          }
          return null;
        }
        normalizedFeedUrl = normalized.url;
      }

      if (!silent) {
        setCheckingUpdate(true);
        setUpdateError(null);
      }
      try {
        const res = await apiClient.checkAppUpdate(
          normalizedFeedUrl ? { feedUrl: normalizedFeedUrl } : undefined
        );
        setUpdateCheckResult(res);
        setUpdateError(null);
        if (res.hasUpdate) {
          if (!silent) {
            pushToast(`发现新版本 v${res.latestVersion.replace(/^v/i, "")}`);
          }
        } else if (!silent) {
          pushToast(`当前已是最新版本（v${res.currentVersion.replace(/^v/i, "")}）`);
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "检查更新失败";
        if (!silent) {
          // 失败时清掉上一次的结果，避免同时出现「已是最新版本」与错误提示两种矛盾信息。
          setUpdateCheckResult(null);
          setUpdateError(msg);
          pushToast(msg, "error");
        }
        return null;
      } finally {
        if (!silent) {
          setCheckingUpdate(false);
        }
      }
    },
    [pushToast]
  );

  /** 在应用内下载当前平台的更新安装包（校验通过后等待用户确认安装） */
  const downloadAppUpdate = useCallback(async () => {
    const download = window.creaoneHost?.downloadUpdate;
    const result = updateCheckResult;
    if (updateTaskView(appUpdateDownload, result).busy) return;
    if (!download || !result?.download) {
      pushToast("当前环境不支持应用内下载，请在浏览器中下载安装包", "error");
      return;
    }
    const asset = result.download;
    const version = result.latestVersion;
    setAppUpdateDownload({
      phase: "downloading",
      version,
      received: 0,
      total: null,
      bytesPerSecond: null,
      error: null,
      filePath: null,
      requiresManualInstall: false
    });
    let sampleAt = Date.now();
    let sampleBytes = 0;
    let speed: number | null = null;
    try {
      const res = await download(asset, progress => {
        // 「就绪」以返回值为准，进度回调只刷新下载与校验阶段。
        if (progress.phase === "ready") return;
        if (progress.phase === "downloading") {
          const now = Date.now();
          const elapsed = (now - sampleAt) / 1000;
          if (elapsed >= 0.5) {
            const instant = Math.max(0, progress.received - sampleBytes) / elapsed;
            speed = speed === null ? instant : speed * 0.6 + instant * 0.4;
            sampleAt = now;
            sampleBytes = progress.received;
          }
        }
        setAppUpdateDownload(prev => ({
          taskId: prev?.taskId,
          phase: progress.phase,
          version,
          received: progress.received,
          total: progress.total,
          bytesPerSecond: progress.phase === "downloading" ? speed ?? prev?.bytesPerSecond ?? null : null,
          error: null,
          filePath: prev?.filePath ?? null,
          requiresManualInstall: false
        }));
      }, version);
      if (!res.ok) {
        setAppUpdateDownload({
          phase: "idle",
          version,
          received: 0,
          total: null,
          bytesPerSecond: null,
          error: res.error ?? "下载更新失败",
          filePath: null
        });
        // 用户主动取消不弹错误提示。
        if (res.error !== "已取消下载") pushToast(res.error ?? "下载更新失败", "error");
        return;
      }
      setAppUpdateDownload({
        phase: "ready",
        version,
        received: 0,
        total: null,
        bytesPerSecond: null,
        error: null,
        filePath: res.filePath ?? null,
        requiresManualInstall: false
      });
      pushToast("更新包已下载完成，点击「重启并安装」完成升级");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "下载更新失败";
      setAppUpdateDownload({
        phase: "idle",
        version,
        received: 0,
        total: null,
        bytesPerSecond: null,
        error: msg,
        filePath: null
      });
      pushToast(msg, "error");
    }
  }, [appUpdateDownload, pushToast, updateCheckResult]);

  /** 取消正在进行的应用内更新下载 */
  const cancelAppUpdateDownload = useCallback(async () => {
    await window.creaoneHost?.cancelUpdateDownload?.(appUpdateDownload?.taskId).catch(() => {});
  }, [appUpdateDownload?.taskId]);

  /** 退出工作台并安装已下载的更新包；安装成功时应用会自行退出重启 */
  const installAppUpdate = useCallback(async () => {
    const install = window.creaoneHost?.installUpdate;
    const download = appUpdateDownload;
    if (!install || !download?.filePath) return;
    // 下载后又检测到别的版本时，旧安装包不能再装。
    if (!updateTaskView(download, updateCheckResult).ready) {
      pushToast("请重新检查更新以核验安装包版本", "error");
      return;
    }
    setAppUpdateDownload(prev =>
      prev ? { ...prev, phase: "preparing", received: 0, total: null, bytesPerSecond: null, error: null,
        requiresManualInstall: false } : prev
    );
    try {
      localStorage.setItem("creaone.update.pendingVersion", download.version.replace(/^v/i, ""));
    } catch {
      // 本地存储不可用时仍继续安装。
    }
    try {
      const res = await install(download.filePath, progress => {
        setAppUpdateDownload(prev =>
          prev
            ? {
                ...prev,
                phase: progress.phase,
                received: progress.received,
                total: progress.total,
                bytesPerSecond: null,
                error: null,
                requiresManualInstall: false
              }
            : prev
        );
      }, download.version);
      if (res.ok) return;
      try {
        localStorage.removeItem("creaone.update.pendingVersion");
      } catch { /* 忽略清理异常 */ }
      if (res.downloadRequired) {
        // 安装包丢失或被改动：整份作废，回到可重新下载的状态。
        setAppUpdateDownload(null);
        pushToast(res.error ?? "更新包已失效，请重新下载", "error");
        return;
      }
      setAppUpdateDownload(prev =>
        prev
          ? {
              ...prev,
              phase: "ready",
              received: 0,
              total: null,
              bytesPerSecond: null,
              error: res.error ?? "无法自动安装",
              requiresManualInstall: res.requiresManualInstall === true
            }
          : prev
      );
      pushToast(res.error ?? "无法自动安装更新，请手动打开安装包", "error");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "无法自动安装更新";
      try {
        localStorage.removeItem("creaone.update.pendingVersion");
      } catch { /* 忽略清理异常 */ }
      setAppUpdateDownload(prev =>
        prev ? { ...prev, phase: "ready", received: 0, total: null, bytesPerSecond: null, error: msg } : prev
      );
      pushToast(msg, "error");
    }
  }, [appUpdateDownload, pushToast, updateCheckResult]);

  /** 自动安装失败时，打开仍通过校验的安装包让用户手动完成升级。 */
  const openUpdatePackage = useCallback(async (filePathOverride?: string) => {
    const filePath = filePathOverride ?? appUpdateDownload?.filePath;
    if (!filePath) return;
    if (!filePathOverride && !updateTaskView(appUpdateDownload, updateCheckResult).ready) return;
    const open = window.creaoneHost?.openUpdatePackage;
    if (!open) {
      pushToast("当前环境不支持打开安装包，请在下载目录中手动运行", "error");
      return;
    }
    try {
      const result = await open(filePath);
      if (!result.ok) {
        pushToast(result.error ?? "无法打开安装包", "error");
        if (/失效|重新下载/u.test(result.error ?? "")) {
          setAppUpdateDownload(null);
          if (filePathOverride) {
            setUpdateRollback((prev) =>
              prev && prev.packagePath === filePath ? { ...prev, packagePath: null } : prev);
          }
        }
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "无法打开安装包", "error");
    }
  }, [appUpdateDownload, pushToast, updateCheckResult]);

  const turnHarnessMap = useMemo(() => extractTurnHarnessMap(sessionEvents), [sessionEvents]);

  // 标题栏、按轮定位和右栏使用同一份记录，避免按路径计数与时间线计数混用。
  const diffTimeline = useMemo(
    () => mergeDiffTimeline(snapshots, checkpoints, turnHarnessMap, sessionTasks),
    [snapshots, checkpoints, turnHarnessMap, sessionTasks]
  );

  const deliveryCard = useMemo(
    () => deriveDeliveryCardState(sessionEvents, snapshots, checkpoints),
    [sessionEvents, snapshots, checkpoints]
  );

  const scopedSessionWorkflows = useMemo(
    () => filterWorkflowRunsBySession(sessionWorkflows, activeSessionId),
    [sessionWorkflows, activeSessionId]
  );

  const value: WorkbenchContextValue = {
    ...appearanceState,
    osStyle,
    mainView,
    studioMode,
    studioSelectedNodeId,
    studioSelectedRunId,
    dagStudioOpen,
    dagStudioTarget,
    rightCollapsed,
    rightTab,
    settingsOpen,
    settingsTab,
    toggleOsStyle,
    setMainView,
    assistantActiveTab,
    setAssistantActiveTab,
    openAssistantSpace,
    setStudioMode,
    setStudioSelectedNodeId,
    setStudioSelectedRunId,
    openOrchestratorStudio,
    closeOrchestratorStudio,
    openDagStudio,
    closeDagStudio,
    toggleRightPanel,
    deliverable: deliverable?.sessionId === activeSessionId ? deliverable : null,
    openDeliverable,
    closeDeliverable,
    setRightTab,
    diffFocusRequest,
    openTurnDiff,
    clearDiffFocusRequest,
    tableFocusRequest,
    openTurnTable,
    clearTableFocusRequest,
    tablePreviewTurnIds,
    tablePreviewEventIds,
    openSettings,
    closeSettings,
    setSettingsTab,
    storageRequest,
    openStoragePanel,
    consumeStorageRequest,

    runtimeStatus,
    runtimeError,
    runtimeBaseUrl,
    health,
    reconnectRuntime,

    workspaces,
    activeWorkspace,
    sessions,
    activeSession,
    activeScene,
    activePermissionMode,
    scenes,
    scenesLoaded,
    agentConfig,
    createCustomScene,
    updateSceneConfig,
    deleteCustomScene,
    saveAgentConfig,
    sessionGroupMode,
    collapsedSpaces,
    searchQuery,
    setSearchQuery,
    setSessionGroupMode,
    toggleSpaceCollapsed,
    selectWorkspace,
    createWorkspace,
    deleteWorkspace,
    reorderWorkspaces,
    selectSession,
    receiveSession,
    runFocus,
    clearRunFocus: () => setRunFocus(null),
    createSession,
    importExternalSession,
    renameSession,
    togglePinSession,
    deleteSession,
    switchScene,
    switchPermissionMode,
    savingWorkBrowserPreference: activeSessionId !== null && browserPreferenceSaves.includes(activeSessionId),
    setWorkBrowserPreference,
    savingAgentKeepAlive: activeSessionId !== null && agentKeepAliveSaves.includes(activeSessionId),
    setAgentKeepAlive,

    chatEntries,
    sourceTask: sourceTask?.sessionId === activeSessionId ? sourceTask : null,
    setSourceTask,
    history,
    loadEarlier,
    loadingSessionData,
    loadingSessionMessages,
    approvalLoadState,
    isStreaming: streamingTurnId !== null,
    isStopping: streamingTurnId !== null && stoppingTurnId === streamingTurnId,
    streamingTurnId,
    sessionStats,
    compactingSession,
    contextStatus: contextStatusMap[activeSessionId ?? ""],
    pendingToolGroups,
    togglePendingToolGroup: (id: ToolGroupId) => setPendingToolGroups((prev) =>
      toggleToolGroup(prev, id, onDemandToolGroupOptions(plugins))),
    compactCurrentSession,
    attachments,
    addAttachments,
    updateAttachment,
    removeAttachment,
    retryAttachment,
    enqueueAttachmentFiles,
    uploadStandaloneAttachmentFiles,
    fillEmptyDraft,
    clearAllDrafts,
    selectedSkillId,
    setSelectedSkillId,
    messageQueue: queue?.sessionId === activeSessionId ? queue : null,
    editQueue,
    sendGuidance,
    sendMessage,
    summarizeBackgroundWorkers,
    abortGeneration,
    stopBackgroundWorkers,
    stoppingBackgroundWorkers,
    turnInput: turnInput?.sessionId === activeSessionId ? turnInput : null,
    stopAndSend,
    resolveTurnInput,
    pendingApprovals,
    resolvingApprovalIds,
    resolveApproval,
    recheckApprovals,

    cacheDirty,
    refreshContextCache,

    snapshots,
    checkpoints,
    sessionTasks,
    taskProgress,
    chatFeed: chatEntriesRef,
    turnHarnessMap,
    diffTimeline,
    deliveryCard,
    refreshSnapshots,
    refreshCheckpoints,
    refreshSessionTasks,
    cancelAgentTask,
    mergeAgentTask,
    discardAgentTask,
    previewTaskDraft,
    submitTaskDraft,
    revertSingleSnapshot,
    revertTurnSnapshots,
    revertCheckpoint,
    tablePreviews,
    reviewChecklists,
    savingReview,
    toggleReviewItem,
    addReviewItem,
    exportExcelArtifact,
    exportWordArtifact,

    harnesses,
    acpPresets,
    probingHarnessId,
    switchingHarness,
    activeHarness,
    activeHarnessInfo,
    selectedHarnessModelId,
    selectedHarnessProviderId,
    selectedHarnessModelSource,
    setSelectedHarnessModelId,
    refreshHarnesses,
    refreshAcpPresets,
    probeHarness,
    checkHarnessUpdates,
    installHarness,
    updateHarnessConfig,
    createAcpHarness,
    deleteAcpHarness,
    switchSessionHarness,

    orchestrationPresets,
    orchestrationProfile,
    workflowGraphsState,
    sessionWorkflows: scopedSessionWorkflows,
    hasActiveWorkflow: hasActiveWorkflowRun(scopedSessionWorkflows),
    refreshOrchestrationConfig,
    updateOrchestrationProfile,
    refreshWorkflowGraphs,
    createWorkflowGraph,
    updateWorkflowGraph,
    activateWorkflowGraph,
    resetWorkflowGraph,
    deleteWorkflowGraph,
    preflightOrchestration,
    startWorkflow,
    queueWorkflow,
    retryWorkflowStage,
    continueWorkflow,
    recoverWorkflow,
    approveWorkflow,
    abortWorkflow,
    exportWorkflowMarkdown,

    models,
    agentModelConnections,
    refreshAgentModelConnections,
    discoveredContextWindows,
    modelContextWindows,
    modelContextWindowsLoaded,
    currentModelContextResolution,
    refreshModelContextWindows,
    setModelContextWindowOverride,
    selectedModelKey,
    setSelectedModelKey,
    reasoningLevel,
    supportedReasoningLevels,
    setReasoningLevel,
    upsertModel,
    setModelReasoning,
    deleteModel,
    testModel,
    discoverModels,
    reloadModels,
    magpieStatus,
    refreshMagpieStatus,
    syncMagpieModels,
    mcpServers,
    syncMcpServersList,
    upsertMcpServer,
    toggleMcpServer,
    deleteMcpServer,
    testMcpServer,
    plugins,
    skills,
    togglePlugin,
    installPluginZip,
    reloadPlugins,
    deletePlugin,
    teamBundleConfig,
    refreshTeamBundleConfig,
    syncTeamBundle,
    upsertSkill,
    scanSkills,
    toggleSkill,
    updateSkillScene,
    updateSkillAlways,
    memories,
    createMemory,
    deleteMemory,
    updateMemory,

    platformInfo,
    browserState,
    browserBusy,
    refreshBrowserState,
    openBrowserUrl,
    observeBrowser,
    actBrowser,
    toggleBrowserVisibility,
    closeBrowserPage,
    resolveBrowserHandoff,
    clearWorkBrowserStorage,
    desktopState,
    resolvingDesktopHandoff,
    resolveDesktopHandoff,
    revokeDesktopGrant,
    stopDesktopSession,
    refreshDesktopPermissions,
    continueAfterDesktopPermission,

    updateConfig,
    updateCheckResult,
    updateBannerDismissed,
    checkingUpdate,
    savingUpdateConfig,
    updateError,
    appUpdateDownload,
    updateRollback,
    updateRollbackBannerDismissed,
    dismissUpdateRollback,
    dismissUpdateBanner,
    saveUpdateConfig,
    checkAppUpdate,
    downloadAppUpdate,
    cancelAppUpdateDownload,
    installAppUpdate,
    openUpdatePackage,

    desktopConfig,
    appShortcuts,
    savingGlobalShortcut,
    savingTrayLowMemory,
    saveGlobalShortcut,
    saveAppShortcuts,
    saveTrayLowMemory,

    costDisplayConfig,
    exchangeRateStatus,
    savingCostDisplay,
    saveCostDisplayConfig,
    refreshExchangeRates,

    toasts,
    pushToast,
    dismissToast
  };

  return (
    <WorkbenchContext.Provider value={value}>
      <UsageActionsContext.Provider value={usageActions}>
        <UsageContext.Provider value={usage}>{children}</UsageContext.Provider>
      </UsageActionsContext.Provider>
    </WorkbenchContext.Provider>
  );
};

/** 获取工作台状态 Hook */
export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) {
    throw new Error("useWorkbench 必须在 WorkbenchProvider 内部调用");
  }
  return ctx;
}
