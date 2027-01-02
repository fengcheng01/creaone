/**
 * 工作台 Context 接口与状态类型定义（自 workbench.tsx 拆离）
 */

export interface EnqueueAttachmentFilesResult {
  draftKey: string;
  readyIds: string[];
  failedCount: number;
  rejectedByLimit: number;
  ok: boolean;
}

export interface StandaloneUploadOptions {
  /** 发起上传时锁定的目标会话 ID，防止切换会话后上传到错误会话。 */
  sessionId: string | null;
  existingCount: number;
  /** 发出任何网络请求前同步写入直引项与 uploading 占位项。 */
  onPlaceholdersAdded: (items: DraftAttachment[]) => void;
  /** 单个占位项上传结束（ready / failed）后原地结算。 */
  onItemSettled: (localId: string, patch: Partial<DraftAttachment>) => boolean;
  /** 校验该占位项在当前编辑副本实例中是否仍存活且未被用户移除。 */
  isItemActive: (localId: string) => boolean;
}

export interface StandaloneUploadResult {
  readyIds: string[];
  failedCount: number;
  discardedCount: number;
  rejectedByLimit: number;
}

import type {
  AcpHarnessPreset,
  ActBrowserInput,
  ActivateWorkflowGraphResult,
  AgentRuntimeConfig,
  AgentTaskRecord,
  ApprovalDecision,
  ApproveWorkflowInput,
  BrowserMode,
  BrowserSessionState,
  ChatEntry,
  CollaborationMode,
  ContextStatusPayload,
  ContextWindowResolution,
  CostDisplayConfig,
  CostDisplayConfigPatch,
  ExchangeRateStatus,
  CreateAcpHarnessInput,
  CreateMemoryInput,
  CreateSceneInput,
  CreateWorkflowGraphInput,
  CreateWorkspaceInput,
  DeliverableContext,
  DesktopConfig,
  DesktopPublicState,
  DiscoverModelsInput,
  DiscoverModelsResult,
  DraftAttachment,
  DraftPreview,
  DraftSubmitInput,
  DraftSubmitResult,
  ExportArtifactResult,
  ExportExcelInput,
  ExportWordInput,
  ExportWorkflowResult,
  ExtensionPlugin,
  ExtensionSkill,
  ExternalSessionImportResult,
  ExternalSessionRef,
  FileConflictConfirmation,
  FileSnapshot,
  GitCheckpoint,
  MacUpdateRollbackResult,
  GuidanceResult,
  HarnessId,
  HarnessInfo,
  HarnessUpgradeInfo,
  HealthData,
  Input,
  MagpieStatusData,
  McpServer,
  MemoryItem,
  MemoryPatch,
  MessageQueue,
  ModelCheckReport,
  ModelContextWindowItem,
  ModelProvider,
  OrchestrationPreflightInput,
  OrchestrationPreflightResult,
  OrchestrationPreset,
  OrchestrationProfile,
  OrchestrationProfilePatch,
  PendingApprovalRecord,
  PermissionMode,
  PublicAgentModelConnection,
  ExplicitReasoningLevel,
  ReasoningLevel,
  ReviewItemLevel,
  RightTabType,
  RuntimeConfig,
  SavedReview,
  ScanSkillsResult,
  SceneConfig,
  SceneType,
  Session,
  SessionGroupMode,
  SessionStats,
  SettingsTabType,
  StartWorkflowInput,
  SyncMagpieInput,
  SyncTeamBundleInput,
  TablePreviewPayload,
  TeamBundleConfig,
  TeamBundleSyncResult,
  TestMcpServerResult,
  ToastMessage,
  ToolGroupId,
  TurnInputSnapshot,
  UpdateCheckResult,
  UpdateConfig,
  UpdateConfigPatch,
  UpdateHarnessConfigInput,
  UpdateSceneInput,
  UpdateWorkflowGraphInput,
  UpsertMcpServerInput,
  UpsertModelProviderInput,
  UpsertSkillInput,
  WorkflowGraphRecord,
  WorkflowGraphsState,
  WorkflowRetryStageInput,
  WorkflowRun,
  Workspace
} from "../types/contract";
import type { ConflictOperationResult } from "../utils/fileConflictPreview";
import type { useAppearance } from "./useAppearance";
import type { TaskProgress } from "./taskProgress";
import type { ChatFeed } from "./chatFeed";
import type { CodeLocation } from "../utils/codeQuote";
import type { ComposerReplyQuote } from "../utils/composerDraft";
import type { DeliverableSelection } from "../utils/deliverableState";
import type { MergedDiffTimeline } from "../utils/diffTimeline";
import type { DeliveryCardState } from "../utils/deliveryCard";
import type { TurnInputAction } from "../utils/turnInput";
import type { AppShortcutConfig } from "../../../common/shortcuts.ts";

import type { SwitchSessionHarnessOptions } from "../utils/harnessModelSelection";
export type { SwitchSessionHarnessOptions };

export interface RunFocus {
  runId: string;
  label: string;
}

export interface WorkbenchContextValue extends ReturnType<typeof useAppearance> {
  // 界面与主题状态
  osStyle: "mac" | "win";
  mainView: "chat" | "studio" | "tasks" | "assistant";
  studioMode: "design" | "runtime";
  studioSelectedNodeId: string | null;
  studioSelectedRunId: string | null;
  dagStudioOpen: boolean;
  dagStudioTarget: { runId?: string; nodeId?: string; requestId: number } | null;
  rightCollapsed: boolean;
  rightTab: RightTabType;
  deliverable: DeliverableSelection | null;
  openDeliverable: (sessionId: string, path: string, location?: CodeLocation, context?: DeliverableContext) => void;
  closeDeliverable: () => void;
  settingsOpen: boolean;
  settingsTab: SettingsTabType;
  toggleOsStyle: () => void;
  setMainView: (view: "chat" | "studio" | "tasks" | "assistant") => void;
  assistantActiveTab?: "topics" | "memory" | "watches" | "drafts";
  setAssistantActiveTab?: (tab: "topics" | "memory" | "watches" | "drafts") => void;
  openAssistantSpace?: (tab: "topics" | "memory" | "watches" | "drafts") => void;
  setStudioMode: (mode: "design" | "runtime") => void;
  setStudioSelectedNodeId: (nodeId: string | null) => void;
  setStudioSelectedRunId: (runId: string | null) => void;
  openOrchestratorStudio: (mode?: "design" | "runtime", nodeId?: string | null, runId?: string | null) => void;
  closeOrchestratorStudio: () => void;
  openDagStudio: (target?: { runId?: string; nodeId?: string } | null) => void;
  closeDagStudio: () => void;
  toggleRightPanel: () => void;
  setRightTab: (tab: RightTabType) => void;
  /** 从本轮回复定位「变更」面板对应轮次的请求；只在精确匹配到组时高亮，找不到不自动选最新组。 */
  diffFocusRequest: {
    sessionId: string;
    turnId: string;
    source?: "main" | "worktree";
    groupKey?: string;
    nonce: number;
  } | null;
  openTurnDiff: (turnId: string, options?: { source?: "main" | "worktree"; groupKey?: string }) => void;
  clearDiffFocusRequest: () => void;
  /** 本轮回复定位表格预览（保留已有筛选与排序）。 */
  tableFocusRequest: { sessionId: string; turnId: string; nonce: number } | null;
  openTurnTable: (turnId: string) => void;
  clearTableFocusRequest: () => void;
  tablePreviewTurnIds: (string | undefined)[];
  tablePreviewEventIds: (string | undefined)[];
  openSettings: (tab?: SettingsTabType) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTabType) => void;
  storageRequest: {
    sessionId: string; scope: "session" | "all"; selection?: string[]; expandFiles?: boolean; nonce: number;
  } | null;
  openStoragePanel: (sessionId: string, scope?: "session" | "all",
    options?: { selection?: string[]; expandFiles?: boolean }) => Promise<void>;
  consumeStorageRequest: (sessionId: string) => void;

  // Runtime 连接状态
  runtimeStatus: "connecting" | "online" | "offline";
  runtimeError: string | null;
  runtimeBaseUrl: string;
  health: HealthData | null;
  reconnectRuntime: (overrideConfig?: RuntimeConfig | null) => Promise<void>;

  // 工作空间与会话
  workspaces: Workspace[];
  activeWorkspace: Workspace | null;
  sessions: Session[];
  activeSession: Session | null;
  activeScene: SceneType;
  activePermissionMode: PermissionMode;
  scenes: SceneConfig[];
  /** 场景配置是否已从服务端完整加载（false 时 scenes 只是出厂兜底）。 */
  scenesLoaded: boolean;
  agentConfig: AgentRuntimeConfig;
  createCustomScene: (input: CreateSceneInput) => Promise<SceneConfig | null>;
  updateSceneConfig: (id: string, patch: UpdateSceneInput) => Promise<SceneConfig | null>;
  deleteCustomScene: (id: string) => Promise<boolean>;
  saveAgentConfig: (input: Partial<AgentRuntimeConfig>) => Promise<AgentRuntimeConfig | null>;
  sessionGroupMode: SessionGroupMode;
  collapsedSpaces: Record<string, boolean>;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  setSessionGroupMode: (mode: SessionGroupMode) => void;
  toggleSpaceCollapsed: (workspaceId: string) => void;
  selectWorkspace: (workspaceId: string) => Promise<void>;
  createWorkspace: (input: CreateWorkspaceInput) => Promise<Workspace | null>;
  deleteWorkspace: (id: string) => Promise<void>;
  reorderWorkspaces: (ids: string[]) => Promise<boolean>;
  selectSession: (sessionId: string) => Promise<void>;
  receiveSession: (target: Session, options: { activate: boolean; focus?: RunFocus }) => Promise<void>;
  runFocus: RunFocus | null;
  clearRunFocus: () => void;
  createSession: (workspaceId?: string, scene?: SceneType, permissionMode?: PermissionMode) => Promise<Session | null>;
  importExternalSession: (input: ExternalSessionRef & {
    workspaceId?: string;
    createWorkspace?: boolean;
    mode: "resume" | "history";
  }) => Promise<ExternalSessionImportResult | null>;
  renameSession: (sessionId: string, title: string) => Promise<Session | null>;
  togglePinSession: (sessionId: string) => Promise<Session | null>;
  deleteSession: (sessionId: string) => Promise<void>;
  switchScene: (scene: SceneType) => Promise<void>;
  switchPermissionMode: (mode: PermissionMode) => Promise<void>;
  savingWorkBrowserPreference: boolean;
  setWorkBrowserPreference: (prefer: boolean) => Promise<void>;
  savingAgentKeepAlive: boolean;
  setAgentKeepAlive: (keepAlive: boolean) => Promise<void>;

  // 对话消息、输入与流式控制
  chatEntries: ChatEntry[];
  sourceTask: { sessionId: string; turnId: string; path: string; callId?: string } | null;
  setSourceTask: (task: WorkbenchContextValue["sourceTask"]) => void;
  history: HistoryState;
  loadEarlier: () => Promise<void>;
  loadingSessionData: boolean;
  loadingSessionMessages: boolean;
  approvalLoadState: "idle" | "loading" | "ready" | "error";
  isStreaming: boolean;
  isStopping: boolean;
  streamingTurnId: string | null;
  sessionStats: SessionStats;
  compactingSession: boolean;
  /** 当前会话最近一次上下文衔接状态；没有可靠事件时为空，不显示进度。 */
  contextStatus: ContextStatusPayload | undefined;
  /** 下一次发送时按需加载的工具组；只影响 CreaOne 提供的工具，不放宽审批。 */
  pendingToolGroups: ToolGroupId[];
  togglePendingToolGroup: (id: ToolGroupId) => void;
  compactCurrentSession: () => Promise<boolean>;
  attachments: DraftAttachment[];
  addAttachments: (list: DraftAttachment[]) => void;
  updateAttachment: (id: string, patch: Partial<DraftAttachment>) => void;
  removeAttachment: (id: string) => void;
  retryAttachment: (id: string) => Promise<void>;
  enqueueAttachmentFiles: (files: File[]) => Promise<EnqueueAttachmentFilesResult>;
  uploadStandaloneAttachmentFiles: (files: File[], options: StandaloneUploadOptions) => Promise<StandaloneUploadResult>;
  fillEmptyDraft: (sessionId: string, text: string) => boolean;
  clearAllDrafts: () => void;
  selectedSkillId: string | null;
  setSelectedSkillId: (skillId: string | null) => void;
  messageQueue: MessageQueue | null;
  editQueue: (sessionId: string, input: Input<"queueEdit">) => Promise<boolean>;
  sendGuidance: (
    content: string,
    options?: {
      restoreTextOnFailure?: boolean;
      restoreText?: string;
      restoreQuotes?: readonly ComposerReplyQuote[];
    }
  ) => Promise<GuidanceResult | null>;
  sendMessage: (
    content: string,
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
    }
  ) => Promise<boolean>;
  /** 主 Agent 提前退出且后台 Worker 全部落定后，由用户确认发起收口汇总。 */
  summarizeBackgroundWorkers: (turnId: string) => Promise<boolean>;
  abortGeneration: () => Promise<void>;
  /** 主 Agent 已结束而后台 Worker 仍在运行：经整轮停止接口停止全部后台任务；单个 Worker 仍可在任务卡片里单独停止。 */
  stopBackgroundWorkers: () => Promise<void>;
  stoppingBackgroundWorkers: boolean;
  /** 当前会话的轮次能力与「停止当前轮并发送」操作记录；非当前会话时为空。 */
  turnInput: TurnInputSnapshot | null;
  /** 登记停止当前轮并发送；任何拒绝都把原文留在输入框，由用户决定下一步。 */
  stopAndSend: (
    content: string,
    options?: {
      restoreTextOnFailure?: boolean;
      restoreText?: string;
      restoreQuotes?: readonly ComposerReplyQuote[];
    }
  ) => Promise<boolean>;
  /** 处理一条操作记录：取消待发、重试、转为排队、撤回、放回输入框或确认结果。 */
  resolveTurnInput: (requestId: string, revision: number, action: TurnInputAction) => Promise<boolean>;
  pendingApprovals: PendingApprovalRecord[];
  resolvingApprovalIds: Record<string, boolean>;
  resolveApproval: (approvalId: string, decision: ApprovalDecision, reason?: string) => Promise<ApprovalDecision | "expired" | null>;
  /** 手动重新拉取当前会话的待审批快照（审批接口短暂故障后可主动恢复）。 */
  recheckApprovals: () => void;

  // Prompt Cache 延迟生效提示
  cacheDirty: boolean;
  refreshContextCache: () => Promise<void>;

  // 右侧快照、Git Checkpoint、多 Agent 协同任务、交付验证卡、表格预览、评审清单与导出
  snapshots: FileSnapshot[];
  checkpoints: GitCheckpoint[];
  sessionTasks: AgentTaskRecord[];
  taskProgress: TaskProgress;
  chatFeed: ChatFeed;
  turnHarnessMap: Record<string, HarnessId>;
  diffTimeline: MergedDiffTimeline;
  deliveryCard: DeliveryCardState;
  refreshSnapshots: () => Promise<void>;
  refreshCheckpoints: () => Promise<void>;
  refreshSessionTasks: () => Promise<void>;
  cancelAgentTask: (taskId: string) => Promise<boolean>;
  mergeAgentTask: (
    taskId: string,
    force?: boolean,
    confirmation?: FileConflictConfirmation,
  ) => Promise<ConflictOperationResult & { merged?: boolean }>;
  discardAgentTask: (taskId: string) => Promise<boolean>;
  /** 只读预览受管工作树里的试改；不改动工作树或主工作区。 */
  previewTaskDraft: (taskId: string) => Promise<DraftPreview>;
  /** 用户确认后把试改冻结为候选；预览过期等错误原样抛出，由对话框提示重新预览。 */
  submitTaskDraft: (taskId: string, input: DraftSubmitInput) => Promise<DraftSubmitResult>;
  revertSingleSnapshot: (
    snapshotId: string, force?: boolean, confirmation?: FileConflictConfirmation,
  ) => Promise<ConflictOperationResult>;
  revertTurnSnapshots: (
    turnId: string, force?: boolean, confirmation?: FileConflictConfirmation,
  ) => Promise<ConflictOperationResult>;
  revertCheckpoint: (
    checkpointId: string,
    filePath?: string,
    force?: boolean,
    confirmation?: FileConflictConfirmation,
  ) => Promise<ConflictOperationResult>;
  tablePreviews: TablePreviewPayload[];
  reviewChecklists: SavedReview[];
  savingReview: boolean;
  toggleReviewItem: (checklistIndex: number, itemId: string) => Promise<boolean>;
  addReviewItem: (checklistIndex: number, level: ReviewItemLevel, text: string) => Promise<boolean>;
  exportExcelArtifact: (payload: ExportExcelInput) => Promise<ExportArtifactResult | null>;
  exportWordArtifact: (payload: ExportWordInput) => Promise<ExportArtifactResult | null>;

  // 多 Agent Harness 控制面
  harnesses: HarnessInfo[];
  acpPresets: AcpHarnessPreset[];
  probingHarnessId: HarnessId | null;
  switchingHarness: boolean;
  activeHarness: HarnessId;
  activeHarnessInfo: HarnessInfo;
  selectedHarnessModelId: string;
  selectedHarnessProviderId: string;
  selectedHarnessModelSource: "default" | "native" | "creaone";
  setSelectedHarnessModelId: (
    harnessId: HarnessId,
    modelId: string,
    providerId?: string,
    modelSource?: "default" | "native" | "creaone"
  ) => void;
  refreshHarnesses: () => Promise<HarnessInfo[]>;
  refreshAcpPresets: () => Promise<AcpHarnessPreset[]>;
  probeHarness: (id: HarnessId, options?: { silent?: boolean }) => Promise<HarnessInfo | null>;
  checkHarnessUpdates: () => Promise<HarnessUpgradeInfo[] | null>;
  installHarness: (id: HarnessId, upgrade?: boolean) => Promise<boolean>;
  updateHarnessConfig: (id: HarnessId, input: UpdateHarnessConfigInput) => Promise<HarnessInfo | null>;
  createAcpHarness: (input: CreateAcpHarnessInput) => Promise<HarnessInfo | null>;
  deleteAcpHarness: (id: HarnessId) => Promise<boolean>;
  switchSessionHarness: (
    harnessId: HarnessId,
    modelId?: string,
    options?: SwitchSessionHarnessOptions
  ) => Promise<boolean>;

  // 内置多 Agent 闭环编排流水线与可视化图文档
  orchestrationPresets: OrchestrationPreset[];
  orchestrationProfile: OrchestrationProfile;
  workflowGraphsState: WorkflowGraphsState;
  sessionWorkflows: WorkflowRun[];
  hasActiveWorkflow: boolean;
  refreshOrchestrationConfig: () => Promise<void>;
  updateOrchestrationProfile: (patch: OrchestrationProfilePatch) => Promise<OrchestrationProfile | null>;
  refreshWorkflowGraphs: () => Promise<WorkflowGraphsState | null>;
  createWorkflowGraph: (input: CreateWorkflowGraphInput) => Promise<WorkflowGraphRecord | null>;
  updateWorkflowGraph: (graphId: string, input: UpdateWorkflowGraphInput) => Promise<WorkflowGraphRecord | null>;
  activateWorkflowGraph: (graphId: string) => Promise<ActivateWorkflowGraphResult | null>;
  resetWorkflowGraph: (graphId: string) => Promise<WorkflowGraphRecord | null>;
  deleteWorkflowGraph: (graphId: string) => Promise<boolean>;
  preflightOrchestration: (
    input?: OrchestrationPreflightInput
  ) => Promise<OrchestrationPreflightResult | null>;
  startWorkflow: (input: StartWorkflowInput) => Promise<WorkflowRun | null>;
  queueWorkflow: (input: StartWorkflowInput) => Promise<MessageQueue | null>;
  retryWorkflowStage: (runId: string, role: string, input: WorkflowRetryStageInput) => Promise<WorkflowRun | null>;
  continueWorkflow: (runId: string) => Promise<WorkflowRun | null>;
  recoverWorkflow: (runId: string) => Promise<WorkflowRun | null>;
  approveWorkflow: (runId: string, input: ApproveWorkflowInput) => Promise<WorkflowRun | null>;
  abortWorkflow: (runId: string) => Promise<boolean>;
  exportWorkflowMarkdown: (runId: string) => Promise<ExportWorkflowResult | null>;

  // 模型、Magpie 路由、MCP、插件/Skill、团队配置包、两级记忆
  models: ModelProvider[];
  agentModelConnections: PublicAgentModelConnection[];
  refreshAgentModelConnections?: () => Promise<PublicAgentModelConnection[] | null>;
  discoveredContextWindows: Record<string, number>;
  modelContextWindows: Record<string, ModelContextWindowItem>;
  modelContextWindowsLoaded: boolean;
  currentModelContextResolution: ContextWindowResolution | null;
  refreshModelContextWindows: () => Promise<void>;
  setModelContextWindowOverride: (
    providerId: string,
    modelId: string,
    tokens: number
  ) => Promise<ModelContextWindowItem | null>;
  selectedModelKey: string;
  setSelectedModelKey: (key: string) => void;
  reasoningLevel: ReasoningLevel;
  supportedReasoningLevels: ExplicitReasoningLevel[];
  setReasoningLevel: (level: ReasoningLevel) => void;
  upsertModel: (input: UpsertModelProviderInput) => Promise<boolean>;
  setModelReasoning: (
    providerId: string,
    modelId: string,
    levels: ExplicitReasoningLevel[]
  ) => Promise<boolean>;
  deleteModel: (id: string) => Promise<void>;
  testModel: (id: string, modelId?: string) => Promise<ModelCheckReport | null>;
  discoverModels: (input: DiscoverModelsInput) => Promise<DiscoverModelsResult | null>;
  reloadModels?: () => Promise<void>;
  magpieStatus: MagpieStatusData | null;
  refreshMagpieStatus: (silent?: boolean, force?: boolean) => Promise<MagpieStatusData | null>;
  syncMagpieModels: (input: SyncMagpieInput) => Promise<boolean>;
  mcpServers: McpServer[];
  syncMcpServersList: () => Promise<void>;
  upsertMcpServer: (
    input: UpsertMcpServerInput,
    options?: { silent?: boolean }
  ) => Promise<{ ok: boolean; error?: string }>;
  toggleMcpServer: (id: string, enabled: boolean) => Promise<void>;
  deleteMcpServer: (id: string) => Promise<void>;
  testMcpServer: (id: string) => Promise<TestMcpServerResult | null>;
  plugins: ExtensionPlugin[];
  skills: ExtensionSkill[];
  togglePlugin: (id: string, enabled: boolean) => Promise<void>;
  installPluginZip: (fileName: string, base64Data: string) => Promise<boolean>;
  reloadPlugins: () => Promise<void>;
  deletePlugin: (id: string) => Promise<void>;
  teamBundleConfig: TeamBundleConfig | null;
  refreshTeamBundleConfig: () => Promise<void>;
  syncTeamBundle: (input: SyncTeamBundleInput) => Promise<TeamBundleSyncResult | null>;
  upsertSkill: (input: UpsertSkillInput) => Promise<boolean>;
  scanSkills: (workspaceId?: string) => Promise<ScanSkillsResult | null>;
  toggleSkill: (id: string, enabled: boolean) => Promise<void>;
  updateSkillScene: (id: string, scene: SceneType) => Promise<void>;
  updateSkillAlways: (id: string, always: boolean) => Promise<void>;
  memories: MemoryItem[];
  createMemory: (input: CreateMemoryInput) => Promise<boolean>;
  deleteMemory: (id: string) => Promise<void>;
  updateMemory: (id: string, patch: MemoryPatch) => Promise<boolean>;

  // 宿主平台信息与工作浏览器状态（Wave 2）
  platformInfo: { platform: "win32" | "darwin" | "linux"; version: string } | null;
  browserState: BrowserSessionState | null;
  browserBusy: boolean;
  refreshBrowserState: () => Promise<BrowserSessionState | null>;
  openBrowserUrl: (url: string, mode?: BrowserMode) => Promise<BrowserSessionState | null>;
  observeBrowser: (mode?: BrowserMode) => Promise<BrowserSessionState | null>;
  actBrowser: (input: ActBrowserInput) => Promise<BrowserSessionState | null>;
  toggleBrowserVisibility: (visible?: boolean) => Promise<BrowserSessionState | null>;
  closeBrowserPage: () => Promise<BrowserSessionState | null>;
  resolveBrowserHandoff: (action: "resume" | "cancel") => Promise<BrowserSessionState | null>;
  clearWorkBrowserStorage: () => Promise<boolean>;
  desktopState: DesktopPublicState | null;
  resolvingDesktopHandoff: boolean;
  resolveDesktopHandoff: (action: "resume" | "cancel") => Promise<void>;
  revokeDesktopGrant: () => Promise<void>;
  stopDesktopSession: () => Promise<void>;
  refreshDesktopPermissions: (restartHelper?: boolean) => Promise<import("../types/contract").DesktopPermissionRefreshResult | null>;
  continueAfterDesktopPermission: () => Promise<void>;

  // 轻量检查更新状态与配置（Wave 2）
  updateConfig: UpdateConfig | null;
  updateCheckResult: UpdateCheckResult | null;
  updateBannerDismissed: boolean;
  checkingUpdate: boolean;
  savingUpdateConfig: boolean;
  updateError: string | null;
  appUpdateDownload: AppUpdateDownloadState | null;
  /** macOS 自动回滚后的一次性结果；用于恢复后的失败提示与手动安装入口。 */
  updateRollback: MacUpdateRollbackResult | null;
  updateRollbackBannerDismissed: boolean;
  dismissUpdateRollback: () => void;
  dismissUpdateBanner: () => void;
  saveUpdateConfig: (patch: UpdateConfigPatch) => Promise<UpdateConfig | null>;
  checkAppUpdate: (options?: { feedUrl?: string; silent?: boolean }) => Promise<UpdateCheckResult | null>;
  downloadAppUpdate: () => Promise<void>;
  cancelAppUpdateDownload: () => Promise<void>;
  installAppUpdate: () => Promise<void>;
  openUpdatePackage: (filePathOverride?: string) => Promise<void>;

  // 桌面宿主配置（全局唤起快捷键，空字符串表示关闭）
  desktopConfig: DesktopConfig | null;
  appShortcuts: AppShortcutConfig;
  savingGlobalShortcut: boolean;
  savingTrayLowMemory: boolean;
  saveGlobalShortcut: (accelerator: string) => Promise<DesktopConfig | null>;
  saveAppShortcuts: (config: AppShortcutConfig) => Promise<DesktopConfig | null>;
  saveTrayLowMemory: (config: NonNullable<DesktopConfig["trayLowMemory"]>) => Promise<DesktopConfig | null>;

  // 全局费用显示币种与汇率参考
  costDisplayConfig: CostDisplayConfig;
  exchangeRateStatus: ExchangeRateStatus | null;
  savingCostDisplay: boolean;
  saveCostDisplayConfig: (patch: CostDisplayConfigPatch) => Promise<CostDisplayConfig | null>;
  refreshExchangeRates: () => Promise<ExchangeRateStatus | null>;

  // Toast 通知
  toasts: ToastMessage[];
  pushToast: (text: string, kind?: "info" | "error") => void;
  dismissToast: (id: string) => void;
}

export type HistoryState = { before: number | null; pages: ChatEntry[][]; loading: boolean };
export const initialHistory: HistoryState = { before: null, pages: [], loading: false };

/** 应用内更新下载与安装的界面状态；version 用于丢弃过期安装包。 */
export interface AppUpdateDownloadState {
  taskId?: string;
  phase: "idle" | "downloading" | "verifying" | "ready" | "preparing" | "staging" | "restarting";
  version: string;
  received: number;
  total: number | null;
  bytesPerSecond: number | null;
  error: string | null;
  filePath: string | null;
  /** 自动安装无法继续，需要手动打开已下载的安装包。 */
  requiresManualInstall?: boolean;
}
