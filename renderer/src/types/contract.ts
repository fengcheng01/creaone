/** Wire types come from the runtime contract. The remaining models describe renderer state. */
import type {
  DesktopActionGrantLevel, DesktopCapabilityKind, DesktopExecutionTrace, DesktopFailureReason, DesktopPermissionKey,
} from "../../../common/computer-use.ts";
export type {
  DesktopActionGrantLevel, DesktopCapabilityKind, DesktopExecutionTrace, DesktopFailureReason, DesktopPermissionKey,
};
export type {
  ComputerUseConfig, ComputerUseConfigPatchInput, ComputerUseDiagnostics, ComputerUseView, DesktopActionPhase,
  CostDisplayConfig, CostDisplayConfigPatch, CostDisplaySettingsPayload, DisplayCurrency, ExchangeRateMode, ExchangeRateStatus,
  DesktopHostSigningInfo, DesktopPermissionRefreshResult, DesktopPublicState,
} from "../../../src/shared/contract.ts";
import type * as Wire from "../../../src/shared/contract.ts";
export type {
  AssistantActionDraft, AssistantBudgetAction, AssistantCheckMode, AssistantDraftConfirm,
  AssistantDraftConfirmResult, AssistantDraftCreate, AssistantDraftKind, AssistantDraftStatus,
  AssistantEngineSpec, AssistantMemory, AssistantMemoryCreate, AssistantMemoryKind, AssistantMemoryPatch,
  AssistantNotifyPolicy, AssistantPermissionCap, AssistantProfile, AssistantProfilePatch,
  AssistantProjectTaskCreate, AssistantRunningEngine, AssistantStopPolicy, AssistantTopic, AssistantTopicCreate,
  AssistantTopicEnginePatch, AssistantTopicKind, AssistantUpdatedPayload, AssistantUsageSummary,
  AssistantWatch, AssistantWatchCreate, AssistantWatchKind, AssistantWatchPatch,
  AssistantWatchTriggerResult,
} from "../../../src/shared/personal-assistant.ts";
export type {
  AcceptanceCriterion, AcceptProjectTaskInput, AssignProjectTaskInput, CreateProjectTaskInput,
  ExecutionRun, ExecutionRunStatus, ExecutionTrigger, JobKind, MemoryBudgetSnapshot, PermissionCap,
  ProjectTask, ProjectTaskEvent, ProjectTaskStatus, ScheduleRule,
} from "../../../src/shared/project-control.ts";
import type {
  AgentRuntimeConfig, ApprovalApplicant, AttachmentMeta, CreaOneHostBridge, ExternalSessionHarness, HandoffMode,
  HarnessHandoffResultPayload, HarnessId,
  DesktopConfig, OrchestrationProfile, RightTabType, SceneConfig, SceneType, SessionStats, WorkflowGraphRecord, WorkflowRun,
  ToolExecutionTrace, ToolMcpMeta,
} from "../../../src/shared/contract.ts";
export type {
  AcpHarnessPreset, AgentModelAuthMode, AgentModelConnectionInput, AgentModelProtocol, PublicAgentModelConnection,
  AgentRuntimeConfig, AgentTaskDraft, AgentTaskMode, AgentTaskRecord, AgentTaskStatus, AgentTaskUsageSummary, ApiType,
  ApprovalApplicant, AutonomousCollaborationConfig, AutonomousHarnessPolicy, AutonomousTurnSnapshot,
  AttachmentCheckResult, AttachmentInput, AttachmentKind, AttachmentMeta, BrowserActionReceipt, BrowserActionType, BrowserElementInfo, BrowserMode,
  BrowserSessionState, CancelTaskResult, CheckUpdateInput, CheckpointCreatedPayload, CompactSessionResult,
  VersionStorage, VersionStorageFile, VersionStorageSession, VersionCleanupRecord, VersionStorageSelection,
  VersionStorageSchedule, VersionScheduleRun, VersionScheduleMode, VersionScheduleHistoryEntry,
  VersionReminderHistoryEntry, VersionReminderChannel, VersionStorageReminder, VersionDiffExportField,
  VersionDiffCellChange, NotificationStatus, StorageOverview, StorageFileEntry, StorageDeletion,
  StorageDeletionItemResult, StorageBatchDeletion, StorageRetentionRule, StorageRetentionPolicyInput, StorageRetentionPolicy,
  StorageRetentionTrigger, StorageRetentionStatus, StorageRetentionRun, StorageRetentionArea,
  StorageRetentionReason, StorageRetentionFile, StorageRetentionAreaState, StorageRetentionState,
  StorageRetentionRunResult, MovePreview, MoveResult, SheetChanges,
  WorkbookFilterField, WorkbookFilterPortable, WorkbookFilterRange,
  WorkbookDiffPage, DeliverableAction, DeliverableContext, DeliverableErrorReason, DeliverableInfo, DeliverableKind, DeliverableResult, HtmlPreviewResourceSummary, HtmlVisualPreview, SessionFile, FileCatalog, FileVersion, FileVersions, VersionDiff,
  RendererJankSample, WorkbenchRestoreDiagSample, WorkbenchVisibilitySnapshot, WorkbenchWindowState,
  CollaborationMode, ContextBudgetMode, ContextStatusPayload, ContextWindowResolution, ContextWindowSource, CreaOneHostBridge, CreateAcpHarnessInput,
  CreateWorkflowGraphInput, DefaultPermissionMode, DeleteAcpHarnessResult, DesktopConfig, DesktopConfigPatch, DiscardTaskResult, DraftAttachment,
  DraftPreview, DraftPreviewFile, DraftSubmitInput, DraftSubmitResult,
  ExternalSessionHarness, ExternalSessionImportResult, ExternalSessionMessage, ExternalSessionPreview,
  ExternalSessionRef, ExternalSessionSummary,
  GitCheckpoint, GitCheckpointFile, GuidanceResult, HandoffFallbackReason, HandoffMode, HarnessCapabilities, HarnessId, HarnessInfo,
  HarnessHandoffOutcome, HarnessHandoffResultPayload, HarnessModelOption, HarnessSwitchedPayload, HarnessUpgradeInfo, ListModelContextWindowsResult, MagpieModelItem,
  FastshAccelerationStatus, MagpieStatusData, McpStatus, ToolExecutionTrace,
  ProcessMemoryDiagnostic,
  MergeTaskInput, MergeTaskResult, MessageInput, ModelCheckClient, ModelCheckErrorKind, ModelCheckOutcome, ModelCheckPhase,
  ModelCheckPhaseResult, ModelCheckReport, ModelCheckTarget, ModelCheckVerdict, ModelContextWindowItem,
  ApplyModelSyncInput, BillingMode, ConvertedCostEstimate, CurrencyCostTotals, ExchangeRateRef,
  FieldResolution, ModelDependencyItem, ModelLifecycleState, ModelPricingRecord, ModelsDevCatalogStatus,
  ModelSpecConfidence, ModelSpecFieldSource, ModelSpecIdentity, ModelSpecOverrideRecord,
  ModelSyncApplyResult, ModelSyncBlockedRemoval, ModelSyncPreviewResult, ModelSyncSpecDiff, MultiCurrencyCostSummary, PricingSource, PricingTier,
  RawProviderPricingMetadata, RequestCostBreakdown, RequestCostStatus, RoutingMemberCapabilities,
  UnifiedModelCapabilities, UnifiedModelSpecItem, UpdateModelPricingInput, UpdateModelSpecInput,
  StoredVisionCapabilityRecord, VerifiedVisionCapability, VisionCheckChallengeSummary, VisionCheckReport, VisionCheckStatus,
  VisionSupportResolution, VisionSupportSource,
  ObserveBrowserInput, OpenBrowserInput,
  OrchestrationModelSource, OrchestrationPreflightInput, OrchestrationPreflightResult, OrchestrationPreflightRole, OrchestrationPreset,
  OrchestrationProfile, OrchestrationProfilePatch, OrchestrationRoleConfig, OrchestrationRoleId,
  OrchestratorAgentOption,
  PendingApprovalRecord, PendingApprovalTarget, PermissionMode, ProjectActionEnvironmentCheck, ProjectActionId,
  PreviewResource, PreviewTicketResult,
  ProjectActionPresetSummary, ProjectActionResult, ProjectActionStatus, ProjectActionTestStats,
  ReasoningLevel, ExplicitReasoningLevel, ResolveBrowserHandoffInput, RevertCheckpointInput, RevertCheckpointResult,
  FileConflictConfirmation, FileConflictPreview, FileConflictPreviewData, FileConflictSide, RevertSkippedFile,
  ReviewChecklistPayload, RightTabType, RuntimeConfig, SaveWorkspaceProjectActionsInput, SceneConfig,
  SceneType, Session, SessionHandoffAttachment, SessionHandoffCard, SessionHandoffCodeReference,
  SessionHandoffExcerpt, SessionHandoffOption,
  SessionHandoffSelection, SessionStats, SessionThroughputStats, ModelThroughputStats, TurnAverageStats,
  CacheMetricsSource, CacheUsageBreakdown, UsageCacheCoverage, TurnTelemetryTokens,
  ModelMetricSource, ModelMetricPhase, SetBrowserVisibilityInput, SetModelContextWindowInput,
  SseTurnMetricsPayload, SwitchSessionHarnessInput, SwitchSessionHarnessResult, TablePreviewPayload,
  TaskCompletedPayload, TaskDiscardedPayload, TaskDispatchedPayload, TaskHistory, TaskHistoryIssue, TaskHistoryRange, TaskHistoryStatus,
  TaskHistorySummary, TaskHistoryTrendPoint,
  TaskDraftSubmittedPayload, TaskMergedPayload, TaskOutOfScopePayload, TaskProgressPayload, ToolGroupId,
  TeamBundleConfig, TeamBundleSyncResult, TurnInputOperation, TurnInputOperationState, TurnInputSnapshot, UpdateCheckResult, UpdateConfig, UpdateConfigPatch,
  UpdateDownloadAsset, UpdateDownloadPhase, UpdateDownloadProgress, UpdateDownloadResult, UpdateTaskState,
  MacUpdateRollbackReason, MacUpdateRollbackResult,
  UpdateHarnessConfigInput, UpdateInstallPhase, UpdateInstallProgress, UpdateInstallResult, UpdateWorkflowGraphInput, WorkflowGraphEdge,
  WorkflowGraphEdgeKind, WorkflowGraphNode, WorkflowGraphNodeType, WorkflowGraphPermission,
  WorkflowGraphRecord, WorkflowGraphsState, WorkflowHaltReason, WorkflowRetryStageInput, WorkflowRetryStageResult, WorkflowReviewIssue,
  WorkflowFailureCategory, WorkflowImplementationMode, WorkflowModelBinding,
  WorkflowRecoveryAction, WorkflowRecoveryCheck, WorkflowRecoveryDecision, WorkflowRecoveryOutcome, WorkflowRecoveryRecord,
  WorkflowReviewRound, WorkflowRun, WorkflowRunMode, WorkflowRunStatus, WorkflowStageFileDiff,
  WorkflowFileFingerprint, WorkflowOperationKind, WorkflowStageRecord, WorkflowStageReviewResult,
  WorkflowTraceEntry, WorkflowTraceLane,
  WorkflowWorkspaceFingerprint, WorkflowWorkspaceVerification, Workspace, WorkspaceKind,
  WorkspaceProjectActionsConfig, WorkspaceProjectActionsResponse, WorktreeReadyPayload,
  ArtifactPreview, DatabaseStats, DeferredTurnActivitySummary, DeferredTurnCapabilitiesSummary, HistoryEvent, HistoryPage, Input, MessageQueue, MessageQueueItem,
  LoadedSkillStatus, ToolMcpMeta, ToolMcpSource, TurnMcpCapabilityTotal, TurnSkillToolCapabilityTotal,
  MessageQueueMessageItem, SavedReview, SessionActivity, StreamEvents, TaskHistoryRecord,
  TaskNavigationTarget, TaskNotificationQuietHours, TaskNotificationSettings, TaskUsage, TurnActivityPage,
  TaskBudgetBreakdownItem, TaskBudgetControlMode, TaskBudgetDiagnosticsReport, TaskBudgetDimension,
  TaskBudgetLimit, TaskBudgetSnapshot, TaskBudgetStatus, TaskCostStatus, UsageCompleteness,
  TurnInputOperationKind, TurnInputReasonCode, UsageSource, WriteRecovery,
  PromptPolishConfirmedFallback, PromptPolishFallbackCandidate, PromptPolishReasonCode, PromptPolishRequest, PromptPolishResult,
  PromptPolishRoute, PromptPolishUsage, PromptPolishUsageCompleteness, UtilityUsageLogEntry, UtilityUsageStatus, UtilityUsageSummary,
  UtilityModelAvailability, UtilityModelCandidate, UtilityModelState, UtilityModelTarget,
} from "../../../src/shared/contract.ts";

export type ActBrowserInput = Wire.BrowserAction;
export type ApiResponse<T> = Wire.ApiResponse<T>;
export type ApprovalDecision = Wire.Decision;
export type ApprovalResolutionReason = Wire.ApprovalResolutionReason;
export type ApproveWorkflowInput = Wire.WorkflowApproveInput;
export type CompactSessionInput = Wire.Input<"compact">;
export type CreateMemoryInput = Wire.Input<"memory">;
export type CreateSceneInput = Wire.SceneCreateInput;
export type CreateSessionInput = Wire.Input<"session">;
export type CreateWorkspaceInput = Wire.Input<"workspace">;
export type DiscoveredModelItem = Wire.ModelDiscoverItem;
export type DiscoverModelsInput = Wire.Input<"modelDiscover">;
export type ExportExcelInput = Wire.Input<"exportExcel"> | Wire.Input<"exportTableRows">;
export type ExportWordInput = Wire.Input<"exportWord">;
export type FileSnapshot = Wire.Snapshot;
export type HarnessResumeFallbackPayload = Wire.StreamEvents["harness_resume_fallback"];
export type SseHarnessHandoffResultPayload = Wire.StreamEvents["harness_handoff_result"];
export type InstallPluginZipInput = Wire.Input<"pluginInstall">;
export type McpServer = Wire.PublicMcpServer;
export type McpToolInfo = Wire.McpToolSummary;
export type McpTransport = Wire.McpServer["transport"];
/** 内置 IDEA 集成由后端统一管理，状态值保留为可扩展字符串以兼容后续版本。 */
export type IdeaIntegrationStatus =
  | "disabled"
  | "scanning"
  | "needs_setup"
  | "waiting_for_ide"
  | "limited"
  | "ready"
  | "error";

export interface IdeaInstallationView {
  id: string;
  name: string;
  version: string;
  build?: string;
  configDir?: string;
  installedPath?: string;
  installDir?: string | null;
  guidance?: string;
  mcpPlugin?: {
    installed?: boolean;
    version?: string | null;
    compatible?: boolean;
    kind?: string;
  };
  consolePlugin?: {
    installed?: boolean;
    version?: string | null;
    compatible?: boolean;
  };
}

export interface IdeaIntegrationView {
  enabled: boolean;
  status: IdeaIntegrationStatus;
  nativeSelection?: boolean;
  console?: boolean;
  message?: string;
  lastError?: string | null;
  existingManual?: boolean;
  installations: IdeaInstallationView[];
}
export type MemoryItem = Wire.Memory;
export type MemoryPatch = Wire.MemoryPatch;
export type ModelProvider = Wire.PublicModelProvider;
export type ResolveApprovalInput = Wire.Input<"approval">;
export type ReviewChecklistItem = Wire.ReviewChecklistPayload["items"][number];
export type ReviewItemLevel = ReviewChecklistItem["level"];
export type RiskLevel = Wire.Risk;
export type LoadedSkillTrigger = Wire.LoadedSkillTrigger;
export type LoadedSkillNotice = Wire.LoadedSkillNotice;
export type ScanSkillsInput = Wire.Input<"skillScan">;
export type SendMessageInput = Wire.Input<"message">;
export type SessionEventRecord = Wire.HistoryEvent;
export type SseApprovalRequiredPayload = Wire.StreamEvents["approval_required"];
export type SseApprovalResolvedPayload = Wire.StreamEvents["approval_resolved"];
export type SseArtifactPreviewPayload = Wire.StreamEvents["artifact_preview"];
export type SseBrowserHandoffRequiredPayload = Wire.StreamEvents["browser_handoff_required"];
export type SseBrowserHandoffResolvedPayload = Wire.StreamEvents["browser_handoff_resolved"];
export type SseBrowserStateUpdatedPayload = Wire.StreamEvents["browser_state_updated"];
export type SseDesktopStateUpdatedPayload = Wire.StreamEvents["desktop_state_updated"];
export type SseDesktopHandoffRequiredPayload = Wire.StreamEvents["desktop_handoff_required"];
export type SseDesktopHandoffResolvedPayload = Wire.StreamEvents["desktop_handoff_resolved"];
export type SseHeartbeatPayload = Wire.StreamEvents["heartbeat"];
export type SseReasoningDeltaPayload = Wire.StreamEvents["reasoning_delta"];
export type SseSessionCompactedPayload = Wire.StreamEvents["session_compacted"];
export type SseContextStatusPayload = Wire.StreamEvents["context_status"];
export type SseSessionTitleUpdatedPayload = Wire.StreamEvents["session_title_updated"];
export type SseSnapshotCreatedPayload = Wire.StreamEvents["snapshot_created"];
export type SseSubagentCompletedPayload = Wire.StreamEvents["subagent_completed"];
export type SseSubagentStartedPayload = Wire.StreamEvents["subagent_started"];
export type SseTextDeltaPayload = Wire.StreamEvents["text_delta"];
export type SseToolCallPayload = Wire.StreamEvents["tool_call"];
export type SseToolResultPayload = Wire.StreamEvents["tool_result"];
export type SseTurnCompletedPayload = Wire.StreamEvents["turn_completed"];
export type SseTurnErrorPayload = Wire.StreamEvents["turn_error"];
export type SseTurnStartedPayload = Wire.StreamEvents["turn_started"];
export type SseUserMessagePayload = Wire.StreamEvents["user_message"];
export type SseWorkflowDeltaPayload = Wire.StreamEvents["workflow_delta"];
export type SseWorkflowUpdatedPayload = Wire.StreamEvents["workflow_updated"];
export type StartWorkflowInput = Wire.WorkflowStartInput;
export type SyncMagpieInput = Wire.Input<"magpieSync">;
export type SyncTeamBundleInput = Wire.Input<"teamBundleSync">;
export type TableCellValue = Wire.TablePreviewPayload["rows"][number][string];
export type TablePreviewChart = NonNullable<Wire.TablePreviewPayload["chart"]>;
export type UpdateSceneInput = Wire.SceneUpdateInput;
export type UpdateSessionInput = Wire.Input<"sessionUpdate">;
export type UpdateSkillStateInput = Wire.Input<"skillUpdate">;
export type UploadAttachmentInput = Wire.Input<"attachmentUpload">;
export type UpsertMcpServerInput = Wire.Input<"mcp">;
export type UpsertModelProviderInput = Wire.Input<"provider">;
export type UpsertSkillInput = Wire.Input<"skill">;

/** 设置中心 Tab */
export type SettingsTabType =
  | "plugins"
  | "models"
  | "appearance"
  | "preferences"
  | "shortcuts"
  | "mcp"
  | "memory"
  | "scenes"
  | "harnesses"
  | "orchestration"
  | "about";

/** 默认 Agent 运行时配置 */
export const DEFAULT_AGENT_CONFIG: AgentRuntimeConfig = {
  defaultPermissionMode: "standard",
  defaultHarnessId: "",
  backgroundSummaryEnabled: false,
  fastshAccelerationEnabled: true,
  taskStateRecoveryEnabled: false
};

/** 默认全局唤起快捷键，与运行时契约保持一致 */
export const DEFAULT_GLOBAL_SHORTCUT = "Alt+Space";

/** 默认托盘低内存策略：关闭，保留现有常驻行为 */
export const DEFAULT_TRAY_LOW_MEMORY: NonNullable<DesktopConfig["trayLowMemory"]> = {
  enabled: false,
  delaySeconds: 300
};

/** 会话列表分组视图模式 */
export type SessionGroupMode = "space" | "time";

/** 健康检查响应（接口 1） */
export interface HealthData {
  status: string;
  version: string;
  uptimeSec: number;
}

/** 创建默认零值会话遥测统计对象 */
export function createEmptySessionStats(contextWindow = 0): SessionStats {
  return {
    rounds: 0,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    lastContextTokens: 0,
    contextWindow,
    tokensPerSec: 0,
    cacheHitRate: 0
  };
}

/** 前端消息气泡附件展示项（乐观发送期间可暂带本地 previewUrl） */
export interface ChatAttachment extends AttachmentMeta {
  previewUrl?: string;
}

/** 发送用户消息响应（接口 5） */
export interface SendMessageResult {
  turnId: string;
  accepted: boolean;
}

/** 中断生成响应（接口 6） */
export interface AbortSessionResult {
  aborted: boolean;
}

/** 审批处理响应（接口 8） */
export type ResolveApprovalResult = Wire.ResolveApprovalResult;

/** 撤销快照响应（接口 9 / 接口 8 兼容回滚） */
export interface RevertSnapshotResult {
  reverted: boolean;
  snapshotId?: string;
  turnId?: string;
  revertedIds?: string[];
  checkpointId?: string;
  revertedFiles?: string[];
  skippedFiles?: {
    filePath: string;
    reason: "unowned" | "unverified" | "changed" | "conflict";
    detail?:
      | "content_changed"
      | "permission_changed"
      | "write_chain_changed"
      | "missing_after_digest"
      | "legacy_snapshot_lacks_permission"
      | "legacy_snapshot_lacks_evidence"
      | "verification_failed";
  }[];
  partial?: boolean;
}


/** 实时拉取可用模型列表响应 */
export interface DiscoverModelsResult {
  models: DiscoveredModelItem[];
}

export type ExtensionPlugin = Wire.Plugin;

/** 判定插件是否处于异常隔离状态 */
export function isPluginError(plugin: Pick<ExtensionPlugin, "status" | "lastError">): boolean {
  return plugin.status === "error" || Boolean(plugin.lastError);
}

export type ExtensionSkill = Wire.Skill;
export type ExtensionsData = Wire.ExtensionsData;
export type ScanSkillsResult = Wire.ScanSkillsResult;
export type InstallPluginZipResult = Wire.InstallPluginZipResult;

/** 办公文档导出响应 */
export interface ExportArtifactResult {
  filePath: string;
  bytes: number;
}

/** 测试 MCP 连接并刷新工具列表响应 */
export interface TestMcpServerResult {
  ok: boolean;
  tools: McpToolInfo[];
  error: string | null;
}

/** Subagent SSE 事件联合类型 */
export type SubagentEventPayload = SseSubagentStartedPayload | SseSubagentCompletedPayload;

export type { HarnessInstallResult, HarnessInstallResponse } from "../../../src/shared/contract.ts";

declare global {
  interface Window {
    creaoneHost?: CreaOneHostBridge;
  }
}

/* ============================================================================
   前端对话视图归并模型与场景元数据映射
   ============================================================================ */

/** 单个工具调用状态条目 */
export interface ToolTraceItem {
  argsRef?: string;
  outputRef?: string;
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
  status: "running" | "done" | "error" | "interrupted";
  ok?: boolean;
  summary?: string;
  output?: unknown;
  durationMs?: number;
  execution?: ToolExecutionTrace;
  /** 后端上报的结构化 MCP 元数据；存在时优先展示真实服务名与原始工具名。 */
  mcp?: ToolMcpMeta;
}

/** 单个 Subagent 只读子代理调度状态条目 */
export interface SubagentTraceItem {
  precedingTools?: number;
  subagentId: string;
  role: string;
  task: string;
  status: "running" | "done" | "partial" | "error" | "interrupted";
  ok?: boolean;
  incomplete?: boolean;
  incompleteReason?: string;
  summaryTruncated?: boolean;
  result?: string;
  summary?: string;
  durationMs?: number;
}

/** 单个风险审批交互卡片状态 */
export interface ApprovalCardItem {
  budget?: true;
  approvalId: string;
  callId: string;
  toolName: string;
  riskLevel: "L2" | "L3";
  title: string;
  detail: string;
  commandOrPath: string;
  guardrailReason?: string;
  allowSession?: boolean;
  sessionGrantLabel?: string;
  applicants?: ApprovalApplicant[];
  status: "pending" | ApprovalDecision;
  resolutionReason?: ApprovalResolutionReason;
  submitting?: boolean;
  /** true 表示该审批因超时、重启或已结束（如 40401）被前端收敛为失效态 */
  expired?: boolean;
}

/** 前端展示用消息/轮次项 */
export interface ChatEntry {
  /** 回复引用：稳定消息 ID 与发送时快照的安全摘要。 */
  replyTo?: { messageId: string; role: "user" | "assistant" | "system" | "tool"; excerpt: string; createdAt?: string };
  activity?: { callId: string; result: boolean; text: number; reasoning: number; inferred?: true }[];
  endedAt?: string;
  instructions?: { id: string; content: string }[];
  answerStart?: number;
  id: string;
  role: "user" | "assistant" | "system";
  type?: string;
  turnId?: string;
  content: string;
  attachments?: ChatAttachment[];
  attachedFiles?: string[];
  skillNames?: string[];
  skillIds?: string[];
  /** 本轮实际注入正文的 CreaOne 技能清单（不含仅放入目录简介的候选技能）。 */
  loadedSkills?: LoadedSkillNotice[];
  reasoning?: string;
  modelId?: string;
  providerId?: string;
  reasoningLevel?: Wire.ReasoningLevel;
  harnessId?: HarnessId;
  scene?: SceneType;
  harnessSwitch?: {
    handoffId?: string;
    selectionEventId?: string;
    fromHarness: HarnessId;
    toHarness: HarnessId;
    modelId?: string;
    providerId?: string;
    handoffMode: HandoffMode;
    receiverChanged?: boolean;
    result?: HarnessHandoffResultPayload;
    resultOnly?: true;
  };
  /** 来自外部 Agent 历史导入；只展示，不参与本轮统计或自动执行。 */
  imported?: boolean;
  importSource?: {
    harnessId: ExternalSessionHarness;
    externalId: string;
    sourceCreatedAt?: string;
  };
  toolCalls: ToolTraceItem[];
  subagents?: SubagentTraceItem[];
  approvals: ApprovalCardItem[];
  errorMessage?: string;
  errorCategory?: Wire.TurnErrorCategory;
  outcomeStatus?: "failed" | "outcome_unknown";
  recoveryMode?: Wire.TurnRecoveryMode;
  sideEffectsObserved?: boolean;
  confirmedZeroExecution?: boolean;
  autoRetried?: boolean;
  diagnosticId?: string;
  finishReason?: "stop" | "aborted";
  /** true 表示当前轮次达到步数上限并生成阶段性总结 */
  stepLimitReached?: boolean;
  /** 主 Agent 结束时仍有子 Agent 在后台运行；该轮之后一旦开始新轮次即清除。 */
  awaitingWorkers?: boolean;
  isStreaming?: boolean;
  /** 落库事件序号（用于历史快照与实时流顺序兜底判断） */
  eventSeq?: number;
  /** 落库助手消息事件 ID（用于在同一条回复内绑定裸文件名引用）。 */
  messageEventId?: string;
  /** 个人助手通知/交办消息关联的守望、任务、执行与证据元数据（实时流与历史刷新一致）。 */
  assistantMeta?: {
    watchId?: string | null;
    taskId?: string | null;
    runId?: string | null;
    workspaceId?: string | null;
    evidence?: unknown;
  };
  createdAt?: string;
  compactedBeforeSeq?: number;
  compactedCount?: number;
  contextTokensAfter?: number;
  /** true 表示自动换窗摘要，false/undefined 表示手动 /compact */
  compactAuto?: boolean;
  /** 首屏延后加载的工具活动统计；点击展开活动栏后按需分批拉取完整明细。 */
  deferredActivity?: Wire.DeferredTurnActivitySummary & { turnId: string };
}

/** Toast 消息条 */
export interface ToastMessage {
  id: string;
  text: string;
  kind: "info" | "error";
}

export const PROJECT_ACTIONS_STORAGE_NOTE =
  "验证动作预设、本机 JDK/Maven 路径与项目信任状态仅保存在当前电脑的本地数据库，不会随团队配置包导出或同步。";

/** 四大内置默认场景配置（离线/未同步时作为本地兜底） */
export const BUILTIN_SCENES: SceneConfig[] = [
  {
    id: "coding",
    label: "编码工作",
    shortLabel: "编码",
    description: "项目代码阅读、最小改动修复、自动写前快照与单测验证",
    toolsBadge: "按需挂载: 文件快照 · Shell (UTF-8) · 本地编码工具",
    instruction: "先理解现有设计与调用链，以最小兼容改动完成需求并补齐必要边界验证。简单单文件改动直接实施，复杂任务先简洁规划；不得默认提交、推送、发布或做无关重构，验证结论必须基于真实运行结果。",
    defaultRightTab: "diff",
    isBuiltin: true,
    updatedAt: ""
  },
  {
    id: "triage",
    label: "问题排查",
    shortLabel: "排查",
    description: "依据日志与真实证据定位根因，区分已验证事实与假设",
    toolsBadge: "按需挂载: 日志检索 · 分段读取 · 只读诊断命令",
    instruction: "以真实日志、运行状态、版本与复现数据为依据，明确区分已验证事实与待验证假设。优先使用低成本只读检查定位根因后再决定修复方案；禁止反复执行无进展命令。",
    defaultRightTab: "browser",
    isBuiltin: true,
    updatedAt: ""
  },
  {
    id: "review",
    label: "需求评审",
    shortLabel: "评审",
    description: "需求范围核对、边界异常扫描与结构化评审清单输出",
    toolsBadge: "按需挂载: 需求文档解析 · 代码影响面检索 · 结构化评审",
    instruction: "核查需求范围、接口契约、边界场景、数据一致性、交互逻辑与可验收标准。问题按严重程度排序并附具体证据与改进方向；未经用户授权不得直接修改代码。",
    defaultRightTab: "review",
    isBuiltin: true,
    updatedAt: ""
  },
  {
    id: "office",
    label: "办公文档与数据",
    shortLabel: "办公",
    description: "Word 保真排版、PPT 制作美化、Excel 公式与数据分析",
    toolsBadge: "按需挂载: DOCX 保真排版 · PPTX / XLSX 专用工具 · 报告导出",
    instruction: "先区分任务类型：新建文档、完全保真排版、内容润色、数据分析与图表、基于模板制作报告或演示文稿。仅在用户明确允许时才改动文字或数据内容。已有文档优先调用专用结构检查、原地保真修订（默认另存新文件不覆盖原件）与保真/布局验收工具，禁止退化为临时脚本反复重建；缺少真实渲染器时必须如实标明视觉排版尚未验收。",
    defaultRightTab: "table",
    isBuiltin: true,
    updatedAt: ""
  }
];

/** 四大场景元数据常量（保留以兼容既有只读引用） */
export const SCENE_META: Record<
  string,
  { label: string; shortLabel: string; toolsBadge: string; defaultRightTab: RightTabType }
> = Object.fromEntries(
  BUILTIN_SCENES.map((s) => [
    s.id,
    {
      label: s.label,
      shortLabel: s.shortLabel,
      toolsBadge: s.toolsBadge,
      defaultRightTab: s.defaultRightTab
    }
  ])
);

/** 根据场景 ID 与实时场景列表安全解析显示元数据与默认右侧面板（永不返回 undefined） */
export function resolveSceneMeta(
  sceneId: string | undefined,
  scenes: SceneConfig[] = BUILTIN_SCENES
): SceneConfig {
  const id = (sceneId ?? "").trim() || "coding";
  const found = scenes.find((s) => s.id === id) ?? BUILTIN_SCENES.find((s) => s.id === id);
  if (found) return found;
  return {
    id,
    label: id,
    shortLabel: id.slice(0, 6),
    description: "自定义工作场景",
    toolsBadge: "按需挂载: 已启用插件工具与场景指令",
    instruction: "",
    defaultRightTab: "diff",
    isBuiltin: false,
    updatedAt: ""
  };
}

/** 中止流水线响应结果 */
export interface AbortWorkflowResult {
  aborted: boolean;
  run: WorkflowRun;
}

/** 导出流水线 Markdown 响应结果 */
export interface ExportWorkflowResult {
  filename: string;
  markdown: string;
}

/** 激活指定编排图响应体 */
export interface ActivateWorkflowGraphResult {
  activeGraphId: string;
  graph: WorkflowGraphRecord;
  profile: OrchestrationProfile;
}

/** 删除自定义编排图响应体 */
export interface DeleteWorkflowGraphResult {
  deleted: boolean;
  id: string;
  activeGraphId: string;
}
