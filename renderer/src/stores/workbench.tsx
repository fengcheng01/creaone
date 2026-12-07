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
  type AgentRuntimeConfig,
  type AgentTaskRecord,
  type ApprovalDecision,
  type ApproveWorkflowInput,
  type BrowserMode,
  type BrowserSessionState,
  type ChatEntry,
  type CreateAcpHarnessInput,
  type CreateMemoryInput,
  type CreateSceneInput,
  type CreateWorkspaceInput,
  type DiscoverModelsInput,
  type DiscoverModelsResult,
  type ExportArtifactResult,
  type ExportExcelInput,
  type ExportWordInput,
  type ExportWorkflowResult,
  type ExtensionPlugin,
  type ExtensionSkill,
  type FileSnapshot,
  type GitCheckpoint,
  type HarnessId,
  type HarnessInfo,
  type HealthData,
  type MagpieStatusData,
  type McpServer,
  type MemoryItem,
  type ModelProvider,
  type OrchestrationPreflightInput,
  type OrchestrationPreflightResult,
  type OrchestrationPreset,
  type OrchestrationProfile,
  type OrchestrationProfilePatch,
  type PermissionMode,
  type ReviewChecklistItem,
  type ReviewChecklistPayload,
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
  type UpdateCheckResult,
  type UpdateConfig,
  type UpdateConfigPatch,
  type UpdateHarnessConfigInput,
  type UpdateSceneInput,
  type UpsertMcpServerInput,
  type UpsertModelProviderInput,
  type UpsertSkillInput,
  type WorkflowRun,
  type Workspace
} from "../types/contract";
import {
  normalizeBrowserUrl,
  mergeBrowserStateOnHandoffRequired,
  mergeBrowserStateOnHandoffResolved,
  normalizeUpdateFeedPatch
} from "../utils/browserUpdate";
import { deriveDeliveryCardState, type DeliveryCardState } from "../utils/deliveryCard";
import {
  normalizeDefaultPermissionMode,
  normalizePermissionMode,
  resolveNewSessionPermissionMode,
  resolvePermissionModeMeta
} from "../utils/permissions";
import { refreshSkillsAfterScan } from "../utils/skills";
import { resolveModelContextWindow } from "../utils/telemetry";
import {
  DEFAULT_ACP_PRESETS,
  DEFAULT_HARNESS_LIST,
  extractTurnHarnessMap,
  normalizeHarnessId,
  projectEventsToChatEntries,
  resolveHarnessDisplayMeta,
  resolveHarnessEffectiveModel
} from "../utils/harness";
import {
  applyTaskCompleted,
  applyTaskDiscarded,
  applyTaskDispatched,
  applyTaskMerged,
  applyTaskProgress,
  applyWorktreeReady,
  formatCancelTaskFeedback,
  type AgentTaskProgressMeta
} from "../utils/agentTasks";
import {
  DEFAULT_ORCHESTRATION_PRESETS,
  DEFAULT_ORCHESTRATION_PROFILE,
  filterWorkflowRunsBySession,
  hasActiveWorkflowRun,
  normalizeOrchestrationProfile,
  triggerMarkdownDownload,
  upsertWorkflowRun
} from "../utils/orchestration";

export { projectEventsToChatEntries };

const DISCOVERED_CTX_STORAGE_KEY = "creaone.discoveredContextWindows";

/** 读取已缓存的模型发现上下文窗口映射 */
function loadSavedDiscoveredContextWindows(): Record<string, number> {
  try {
    const raw = localStorage.getItem(DISCOVERED_CTX_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) {
        clean[k] = Math.round(v);
      }
    }
    return clean;
  } catch {
    return {};
  }
}

/** 规范化评审条目级别 */
function normalizeReviewLevel(raw: unknown): ReviewItemLevel {
  if (raw === "高危" || raw === "中危" || raw === "边界" || raw === "测试") {
    return raw;
  }
  return "边界";
}

/** 规范化评审清单载荷，确保每条具有唯一 id 与合法 level */
function normalizeReviewChecklistPayload(raw: Record<string, unknown>, fallbackPrefix: string): ReviewChecklistPayload {
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: ReviewChecklistItem[] = rawItems.map((item, idx) => {
    const obj = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    return {
      id: typeof obj.id === "string" && obj.id ? obj.id : `${fallbackPrefix}-${idx}`,
      level: normalizeReviewLevel(obj.level),
      text: typeof obj.text === "string" ? obj.text : String(obj.text ?? ""),
      done: Boolean(obj.done)
    };
  });
  return {
    kind: "review",
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "需求评审清单",
    summary: typeof raw.summary === "string" ? raw.summary : "",
    items
  };
}

/** 规范化表格预览载荷 */
function normalizeTablePreviewPayload(raw: Record<string, unknown>): TablePreviewPayload {
  const columns = Array.isArray(raw.columns)
    ? raw.columns.filter((c): c is string => typeof c === "string")
    : [];
  const rows = Array.isArray(raw.rows)
    ? raw.rows.filter((r): r is Record<string, string | number | boolean | null> => typeof r === "object" && r !== null)
    : [];
  const rawChart = typeof raw.chart === "object" && raw.chart !== null ? (raw.chart as Record<string, unknown>) : null;
  const chart =
    rawChart && typeof rawChart.labelKey === "string" && typeof rawChart.valueKey === "string"
      ? {
          type: rawChart.type === "line" ? ("line" as const) : ("bar" as const),
          labelKey: rawChart.labelKey,
          valueKey: rawChart.valueKey,
          unit: typeof rawChart.unit === "string" ? rawChart.unit : undefined
        }
      : undefined;

  return {
    kind: "table",
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "数据表格预览",
    columns,
    rows,
    chart
  };
}

/** 从持久化会话历史事件中还原右侧表格预览与需求评审清单 */
function extractArtifactPreviewsFromEvents(events: SessionEventRecord[]): {
  tables: TablePreviewPayload[];
  reviews: ReviewChecklistPayload[];
} {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const tables: TablePreviewPayload[] = [];
  const reviews: ReviewChecklistPayload[] = [];

  for (const ev of sorted) {
    if (ev.type !== "artifact_preview") continue;
    const p = ev.payload ?? {};
    const inner =
      typeof p.payload === "object" && p.payload !== null
        ? (p.payload as Record<string, unknown>)
        : (p as Record<string, unknown>);
    const kind = p.kind === "table" || p.kind === "review" ? p.kind : inner.kind;
    if (kind === "table") {
      tables.push(normalizeTablePreviewPayload(inner));
    } else if (kind === "review") {
      reviews.push(normalizeReviewChecklistPayload(inner, `rev-${ev.id}`));
    }
  }

  return { tables, reviews };
}

/** 构造模型选项唯一键 */
export function buildModelKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

/** 拆分模型唯一键 */
export function parseModelKey(key: string): { providerId: string; modelId: string } | null {
  const idx = key.indexOf("::");
  if (idx <= 0) return null;
  return {
    providerId: key.slice(0, idx),
    modelId: key.slice(idx + 2)
  };
}

export interface WorkbenchContextValue {
  // 界面与主题状态
  theme: "light" | "dark";
  osStyle: "mac" | "win";
  rightCollapsed: boolean;
  rightTab: RightTabType;
  settingsOpen: boolean;
  settingsTab: SettingsTabType;
  toggleTheme: () => void;
  toggleOsStyle: () => void;
  toggleRightPanel: () => void;
  setRightTab: (tab: RightTabType) => void;
  openSettings: (tab?: SettingsTabType) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTabType) => void;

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
  selectSession: (sessionId: string) => Promise<void>;
  createSession: (workspaceId?: string, scene?: SceneType, permissionMode?: PermissionMode) => Promise<Session | null>;
  deleteSession: (sessionId: string) => Promise<void>;
  switchScene: (scene: SceneType) => Promise<void>;
  switchPermissionMode: (mode: PermissionMode) => Promise<void>;

  // 对话消息、输入与流式控制
  chatEntries: ChatEntry[];
  loadingSessionData: boolean;
  isStreaming: boolean;
  sessionStats: SessionStats;
  compactingSession: boolean;
  compactCurrentSession: () => Promise<boolean>;
  attachedFiles: string[];
  addAttachedFiles: (files: string[]) => void;
  removeAttachedFile: (file: string) => void;
  selectedSkillId: string | null;
  setSelectedSkillId: (skillId: string | null) => void;
  sendMessage: (content: string) => Promise<boolean>;
  abortGeneration: () => Promise<void>;
  resolveApproval: (approvalId: string, decision: ApprovalDecision, reason?: string) => Promise<void>;

  // Prompt Cache 延迟生效提示
  cacheDirty: boolean;
  refreshContextCache: () => Promise<void>;

  // 右侧快照、Git Checkpoint、多 Agent 协同任务、交付验证卡、表格预览、评审清单与导出
  snapshots: FileSnapshot[];
  checkpoints: GitCheckpoint[];
  sessionTasks: AgentTaskRecord[];
  taskProgressMap: Record<string, AgentTaskProgressMeta>;
  turnHarnessMap: Record<string, HarnessId>;
  deliveryCard: DeliveryCardState;
  refreshSnapshots: () => Promise<void>;
  refreshCheckpoints: () => Promise<void>;
  refreshSessionTasks: () => Promise<void>;
  cancelAgentTask: (taskId: string) => Promise<boolean>;
  mergeAgentTask: (
    taskId: string,
    force?: boolean
  ) => Promise<{ conflict?: boolean; message?: string; merged?: boolean }>;
  discardAgentTask: (taskId: string) => Promise<boolean>;
  revertSingleSnapshot: (snapshotId: string, force?: boolean) => Promise<{ conflict?: boolean; message?: string }>;
  revertTurnSnapshots: (turnId: string, force?: boolean) => Promise<{ conflict?: boolean; message?: string }>;
  revertCheckpoint: (
    checkpointId: string,
    filePath?: string,
    force?: boolean
  ) => Promise<{ conflict?: boolean; message?: string }>;
  tablePreviews: TablePreviewPayload[];
  reviewChecklists: ReviewChecklistPayload[];
  toggleReviewItem: (checklistIndex: number, itemId: string) => void;
  addReviewItem: (checklistIndex: number, level: ReviewItemLevel, text: string) => void;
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
  setSelectedHarnessModelId: (harnessId: HarnessId, modelId: string) => void;
  refreshHarnesses: () => Promise<HarnessInfo[]>;
  refreshAcpPresets: () => Promise<AcpHarnessPreset[]>;
  probeHarness: (id: HarnessId) => Promise<HarnessInfo | null>;
  updateHarnessConfig: (id: HarnessId, input: UpdateHarnessConfigInput) => Promise<HarnessInfo | null>;
  createAcpHarness: (input: CreateAcpHarnessInput) => Promise<HarnessInfo | null>;
  deleteAcpHarness: (id: HarnessId) => Promise<boolean>;
  switchSessionHarness: (harnessId: HarnessId, modelId?: string) => Promise<boolean>;

  // 内置多 Agent 闭环编排流水线
  orchestrationPresets: OrchestrationPreset[];
  orchestrationProfile: OrchestrationProfile;
  sessionWorkflows: WorkflowRun[];
  hasActiveWorkflow: boolean;
  refreshOrchestrationConfig: () => Promise<void>;
  updateOrchestrationProfile: (patch: OrchestrationProfilePatch) => Promise<OrchestrationProfile | null>;
  preflightOrchestration: (
    input?: OrchestrationPreflightInput
  ) => Promise<OrchestrationPreflightResult | null>;
  startWorkflow: (input: StartWorkflowInput) => Promise<WorkflowRun | null>;
  approveWorkflow: (runId: string, input: ApproveWorkflowInput) => Promise<WorkflowRun | null>;
  abortWorkflow: (runId: string) => Promise<boolean>;
  exportWorkflowMarkdown: (runId: string) => Promise<ExportWorkflowResult | null>;

  // 模型、Magpie 路由、MCP、插件/Skill、团队配置包、两级记忆
  models: ModelProvider[];
  discoveredContextWindows: Record<string, number>;
  selectedModelKey: string;
  setSelectedModelKey: (key: string) => void;
  upsertModel: (input: UpsertModelProviderInput) => Promise<boolean>;
  deleteModel: (id: string) => Promise<void>;
  testModel: (id: string, modelId?: string) => Promise<{ ok: boolean; latencyMs: number; replyPreview: string } | null>;
  discoverModels: (input: DiscoverModelsInput) => Promise<DiscoverModelsResult | null>;
  magpieStatus: MagpieStatusData | null;
  refreshMagpieStatus: (silent?: boolean) => Promise<MagpieStatusData | null>;
  syncMagpieModels: (input: SyncMagpieInput) => Promise<boolean>;
  mcpServers: McpServer[];
  upsertMcpServer: (input: UpsertMcpServerInput) => Promise<boolean>;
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
  memories: MemoryItem[];
  createMemory: (input: CreateMemoryInput) => Promise<boolean>;
  deleteMemory: (id: string) => Promise<void>;

  // 宿主平台信息与工作浏览器状态（Wave 2）
  platformInfo: { platform: "win32" | "darwin" | "linux"; version: string } | null;
  browserState: BrowserSessionState | null;
  browserBusy: boolean;
  refreshBrowserState: () => Promise<BrowserSessionState | null>;
  openBrowserUrl: (url: string, mode?: BrowserMode) => Promise<BrowserSessionState | null>;
  observeBrowser: (mode?: BrowserMode) => Promise<BrowserSessionState | null>;
  actBrowser: (input: ActBrowserInput) => Promise<BrowserSessionState | null>;
  toggleBrowserVisibility: (visible?: boolean) => Promise<BrowserSessionState | null>;
  resolveBrowserHandoff: (action: "resume" | "cancel") => Promise<BrowserSessionState | null>;
  clearWorkBrowserStorage: () => Promise<boolean>;

  // 轻量检查更新状态与配置（Wave 2）
  updateConfig: UpdateConfig | null;
  updateCheckResult: UpdateCheckResult | null;
  updateBannerDismissed: boolean;
  checkingUpdate: boolean;
  savingUpdateConfig: boolean;
  updateError: string | null;
  dismissUpdateBanner: () => void;
  saveUpdateConfig: (patch: UpdateConfigPatch) => Promise<UpdateConfig | null>;
  checkAppUpdate: (options?: { feedUrl?: string; silent?: boolean }) => Promise<UpdateCheckResult | null>;

  // Toast 通知
  toasts: ToastMessage[];
  pushToast: (text: string, kind?: "info" | "error") => void;
}

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

/** 读取宿主平台并推导窗口控件默认样式 */
async function detectInitialOsStyle(): Promise<"mac" | "win"> {
  if (window.creaoneHost?.getPlatformInfo) {
    try {
      const info = await window.creaoneHost.getPlatformInfo();
      return info.platform === "darwin" ? "mac" : "win";
    } catch {
      // 忽略异常回退 UA 检测
    }
  }
  return navigator.userAgent.toLowerCase().includes("mac") ? "mac" : "win";
}

export const WorkbenchProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // 1. 界面外观状态
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = localStorage.getItem("creaone.theme");
    return saved === "dark" ? "dark" : "light";
  });
  const [osStyle, setOsStyle] = useState<"mac" | "win">("win");
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [rightTab, setRightTab] = useState<RightTabType>("diff");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabType>("plugins");

  // 2. Runtime 连接状态
  const [runtimeStatus, setRuntimeStatus] = useState<"connecting" | "online" | "offline">("connecting");
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeBaseUrl, setRuntimeBaseUrl] = useState("");
  const [health, setHealth] = useState<HealthData | null>(null);

  // 3. 核心业务数据
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeScene, setActiveScene] = useState<SceneType>("coding");
  const [activePermissionMode, setActivePermissionMode] = useState<PermissionMode>("standard");
  const [scenes, setScenes] = useState<SceneConfig[]>(BUILTIN_SCENES);
  const [agentConfig, setAgentConfig] = useState<AgentRuntimeConfig>(DEFAULT_AGENT_CONFIG);
  const [sessionGroupMode, setSessionGroupMode] = useState<SessionGroupMode>("space");
  const [collapsedSpaces, setCollapsedSpaces] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState("");

  const [chatEntries, setChatEntries] = useState<ChatEntry[]>([]);
  const [loadingSessionData, setLoadingSessionData] = useState(false);
  const [streamingTurnId, setStreamingTurnId] = useState<string | null>(null);
  const [sessionStatsMap, setSessionStatsMap] = useState<Record<string, SessionStats>>({});
  const [compactingSession, setCompactingSession] = useState(false);
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
  const [cacheDirty, setCacheDirty] = useState(false);

  const [snapshots, setSnapshots] = useState<FileSnapshot[]>([]);
  const [checkpoints, setCheckpoints] = useState<GitCheckpoint[]>([]);
  const [sessionTasks, setSessionTasks] = useState<AgentTaskRecord[]>([]);
  const [taskProgressMap, setTaskProgressMap] = useState<Record<string, AgentTaskProgressMeta>>({});
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>(DEFAULT_HARNESS_LIST);
  const [acpPresets, setAcpPresets] = useState<AcpHarnessPreset[]>(DEFAULT_ACP_PRESETS);
  const [probingHarnessId, setProbingHarnessId] = useState<HarnessId | null>(null);
  const [switchingHarness, setSwitchingHarness] = useState(false);
  const [draftHarnessId, setDraftHarnessId] = useState<HarnessId>("creaone-native");
  const [harnessModelsMap, setHarnessModelsMap] = useState<Record<string, string>>({});
  const [orchestrationPresets, setOrchestrationPresets] = useState<OrchestrationPreset[]>(
    DEFAULT_ORCHESTRATION_PRESETS
  );
  const [orchestrationProfile, setOrchestrationProfile] = useState<OrchestrationProfile>(
    DEFAULT_ORCHESTRATION_PROFILE
  );
  const [sessionWorkflows, setSessionWorkflows] = useState<WorkflowRun[]>([]);
  const [sessionEvents, setSessionEvents] = useState<SessionEventRecord[]>([]);
  const [tablePreviews, setTablePreviews] = useState<TablePreviewPayload[]>([]);
  const [reviewChecklists, setReviewChecklists] = useState<ReviewChecklistPayload[]>([]);
  const [models, setModels] = useState<ModelProvider[]>([]);
  const [discoveredContextWindows, setDiscoveredContextWindows] = useState<Record<string, number>>(
    () => loadSavedDiscoveredContextWindows()
  );
  const [selectedModelKey, setSelectedModelKey] = useState<string>("");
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
  const [updateConfig, setUpdateConfig] = useState<UpdateConfig | null>(null);
  const [updateCheckResult, setUpdateCheckResult] = useState<UpdateCheckResult | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [savingUpdateConfig, setSavingUpdateConfig] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const startupUpdateCheckedRef = useRef(false);

  const searchMountedRef = useRef(false);
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const skillsRef = useRef<ExtensionSkill[]>(skills);
  skillsRef.current = skills;
  const scenesRef = useRef<SceneConfig[]>(scenes);
  scenesRef.current = scenes;
  const agentConfigRef = useRef<AgentRuntimeConfig>(agentConfig);
  agentConfigRef.current = agentConfig;
  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const harnessesRef = useRef<HarnessInfo[]>(harnesses);
  harnessesRef.current = harnesses;
  const streamFirstDeltaAtRef = useRef<number | null>(null);
  const streamDeltaCharsRef = useRef<number>(0);
  const streamLastEstimateAtRef = useRef<number>(0);
  const streamHasServerMetricsRef = useRef<boolean>(false);

  /** 发送全局 Toast */
  const pushToast = useCallback((text: string, kind: "info" | "error" = "info") => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setToasts((prev) => [...prev, { id, text, kind }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3200);
  }, []);

  /** 同步主题与 OS 属性到 <html> 根节点 */
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("creaone.theme", theme);
  }, [theme]);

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

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "light" ? "dark" : "light"));
  }, []);

  const toggleOsStyle = useCallback(() => {
    setOsStyle((prev) => (prev === "mac" ? "win" : "mac"));
  }, []);

  const toggleRightPanel = useCallback(() => {
    setRightCollapsed((prev) => !prev);
  }, []);

  const openSettings = useCallback((tab: SettingsTabType = "plugins") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
  }, []);

  /** 拉取模型、引擎列表、扩展、MCP、Magpie、团队配置包、记忆、场景、Agent 配置与更新配置 */
  const loadGlobalConfigs = useCallback(async (workspaceId?: string | null) => {
    const [
      modelList,
      harnessList,
      presetList,
      extData,
      memoryList,
      mcpList,
      magpieData,
      bundleCfg,
      updateCfg,
      sceneList,
      agentCfg,
      orchPresets,
      orchProfile
    ] = await Promise.all([
      apiClient.listModels().catch(() => [] as ModelProvider[]),
      apiClient.listHarnesses().catch(() => [] as HarnessInfo[]),
      apiClient.listAcpPresets().catch(() => [] as AcpHarnessPreset[]),
      apiClient.listExtensions().catch(() => ({ plugins: [], skills: [] })),
      apiClient.listMemories(workspaceId ?? undefined).catch(() => [] as MemoryItem[]),
      apiClient.listMcpServers().catch(() => [] as McpServer[]),
      apiClient.getMagpieStatus().catch(() => null),
      apiClient.getTeamBundleConfig().catch(() => null),
      apiClient.getUpdateConfig().catch(() => null),
      apiClient.listScenes().catch(() => null),
      apiClient.getAgentConfig().catch(() => null),
      apiClient.listOrchestrationPresets().catch(() => null),
      apiClient.getOrchestrationProfile().catch(() => null)
    ]);

    setModels(modelList);
    if (harnessList.length > 0) {
      setHarnesses(harnessList);
    }
    if (presetList.length > 0) {
      setAcpPresets(presetList);
    }
    setPlugins(extData.plugins);
    setSkills(extData.skills);
    setMemories(memoryList);
    setMcpServers(mcpList);
    if (magpieData) {
      setMagpieStatus(magpieData);
    }
    if (bundleCfg) {
      setTeamBundleConfig(bundleCfg);
    }
    if (updateCfg) {
      setUpdateConfig(updateCfg);
    }
    if (sceneList && sceneList.length > 0) {
      setScenes(sceneList);
      scenesRef.current = sceneList;
    }
    if (agentCfg) {
      const normalizedConfig: AgentRuntimeConfig = {
        maxModelSteps: agentCfg.maxModelSteps,
        defaultPermissionMode: normalizeDefaultPermissionMode(agentCfg.defaultPermissionMode)
      };
      agentConfigRef.current = normalizedConfig;
      setAgentConfig(normalizedConfig);
      if (!activeSessionIdRef.current) {
        setActivePermissionMode(normalizedConfig.defaultPermissionMode);
      }
    }
    if (orchPresets && orchPresets.length > 0) {
      setOrchestrationPresets(orchPresets);
    }
    if (orchProfile) {
      setOrchestrationProfile(normalizeOrchestrationProfile(orchProfile));
    }

    setSelectedModelKey((prev) => {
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
  const resetActiveSessionData = useCallback(() => {
    setChatEntries([]);
    setSessionEvents([]);
    setSnapshots([]);
    setCheckpoints([]);
    setSessionTasks([]);
    setSessionWorkflows([]);
    setTaskProgressMap({});
    setTablePreviews([]);
    setReviewChecklists([]);
    setBrowserState(null);
    setStreamingTurnId(null);
    setCacheDirty(false);
  }, []);

  /** 加载指定会话的历史事件、代码快照、Git Checkpoints 与工作浏览器状态 */
  const loadSessionDetail = useCallback(async (sessionId: string) => {
    setLoadingSessionData(true);
    try {
      const [events, snaps, cps, tasks, workflows, bState] = await Promise.all([
        apiClient.listSessionEvents(sessionId),
        apiClient.listSnapshots(sessionId),
        apiClient.listCheckpoints(sessionId).catch(() => [] as GitCheckpoint[]),
        apiClient.listSessionTasks(sessionId).catch(() => [] as AgentTaskRecord[]),
        apiClient.listSessionWorkflows(sessionId).catch(() => [] as WorkflowRun[]),
        apiClient.getBrowserState(sessionId).catch(() => null)
      ]);
      if (activeSessionIdRef.current !== sessionId) return;
      const entries = projectEventsToChatEntries(events, harnessesRef.current);
      const previews = extractArtifactPreviewsFromEvents(events);
      const targetSession = sessionsRef.current.find((s) => s.id === sessionId);
      // 若会话已压缩但历史事件流未记录 session_compacted 事件，兜底补一条摘要条幅
      if (
        targetSession?.summaryText &&
        typeof targetSession.compactedBeforeSeq === "number" &&
        targetSession.compactedBeforeSeq > 0 &&
        !entries.some((e) => e.type === "session_compacted")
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
      if (targetSession?.activeHarness && targetSession.activeHarness !== "creaone-native" && targetSession.activeModel) {
        const hId = targetSession.activeHarness;
        const mId = targetSession.activeModel;
        setHarnessModelsMap((prev) => ({ ...prev, [hId]: mId }));
      }
      setChatEntries(entries);
      setSessionEvents(events);
      setSnapshots(snaps);
      setCheckpoints(cps);
      setSessionTasks(tasks);
      setSessionWorkflows(workflows);
      setTaskProgressMap({});
      setTablePreviews(previews.tables);
      setReviewChecklists(previews.reviews);
      setBrowserState(bState);
      const runningEntry = entries.find((e) => e.isStreaming && e.turnId);
      setStreamingTurnId(runningEntry?.turnId ?? null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "加载会话详情失败";
      pushToast(msg, "error");
    } finally {
      if (activeSessionIdRef.current === sessionId) {
        setLoadingSessionData(false);
      }
    }
  }, [pushToast]);

  /** 初始化 / 重连本地 Runtime */
  const reconnectRuntime = useCallback(
    async (overrideConfig?: RuntimeConfig | null) => {
      setRuntimeStatus("connecting");
      setRuntimeError(null);
      try {
        if (overrideConfig !== undefined) {
          saveDevRuntimeConfig(overrideConfig);
        }
        const cfg = overrideConfig ?? (await resolveRuntimeConfig());
        apiClient.setConfig(cfg);
        setRuntimeBaseUrl(apiClient.getBaseUrl());

        const healthData = await apiClient.getHealth();
        setHealth(healthData);

        const [wsList, sessList] = await Promise.all([
          apiClient.listWorkspaces(),
          apiClient.listSessions()
        ]);
        setWorkspaces(wsList);
        setSessions(sessList);
        mergeSessionsStats(sessList);
        setRuntimeStatus("online");

        // 确定初始激活会话与工作空间
        const firstSession = sessList[0] ?? null;
        const targetWorkspaceId = firstSession?.workspaceId ?? wsList[0]?.id ?? null;
        setActiveWorkspaceId(targetWorkspaceId);

        if (firstSession) {
          setActiveSessionId(firstSession.id);
          setActiveScene(firstSession.scene);
          setActivePermissionMode(normalizePermissionMode(firstSession.permissionMode));
          setRightTab(resolveSceneMeta(firstSession.scene, scenesRef.current).defaultRightTab);
          await loadSessionDetail(firstSession.id);
        } else {
          setActiveSessionId(null);
          const ws = wsList.find((w) => w.id === targetWorkspaceId);
          const defaultScene: SceneType = ws?.kind === "personal" ? "office" : "coding";
          setActiveScene(defaultScene);
          setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
          setRightTab(resolveSceneMeta(defaultScene, scenesRef.current).defaultRightTab);
          resetActiveSessionData();
        }

        await loadGlobalConfigs(targetWorkspaceId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "无法连接到本地 Runtime";
        setRuntimeStatus("offline");
        setRuntimeError(msg);
      }
    },
    [loadGlobalConfigs, loadSessionDetail, mergeSessionsStats, resetActiveSessionData]
  );

  /** 启动时自动连接本地 Runtime */
  useEffect(() => {
    void reconnectRuntime();
  }, [reconnectRuntime]);

  /** 搜索词防抖联动 FTS5 接口 3 */
  useEffect(() => {
    if (!searchMountedRef.current) {
      searchMountedRef.current = true;
      return;
    }
    if (runtimeStatus !== "online") return;
    const timer = window.setTimeout(async () => {
      try {
        const list = await apiClient.listSessions({
          q: searchQuery.trim() || undefined
        });
        setSessions(list);
        mergeSessionsStats(list);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "搜索会话失败";
        pushToast(msg, "error");
      }
    }, 240);
    return () => window.clearTimeout(timer);
  }, [searchQuery, runtimeStatus, pushToast, mergeSessionsStats]);

  /** 在流式增量到达时本地平滑刷新 Token 生成速度（服务端推送 turn_metrics 后即以服务端为准） */
  const bumpLocalStreamRate = useCallback((sessionId: string, deltaLength: number) => {
    if (deltaLength <= 0) return;
    const now = Date.now();
    if (streamFirstDeltaAtRef.current === null) {
      streamFirstDeltaAtRef.current = now;
    }
    streamDeltaCharsRef.current += deltaLength;
    if (streamHasServerMetricsRef.current) return;
    const elapsedMs = now - streamFirstDeltaAtRef.current;
    if (elapsedMs < 250 || now - streamLastEstimateAtRef.current < 280) return;
    streamLastEstimateAtRef.current = now;
    const estimatedRate = Math.max(
      1,
      Math.round((streamDeltaCharsRef.current / 3) / (elapsedMs / 1000))
    );
    setSessionStatsMap((prev) => {
      const base = prev[sessionId] ?? createEmptySessionStats();
      return {
        ...prev,
        [sessionId]: {
          ...base,
          tokensPerSec: estimatedRate
        }
      };
    });
  }, []);

  /** 订阅当前活跃会话的 SSE 实时事件流 */
  useEffect(() => {
    if (runtimeStatus !== "online" || !activeSessionId) return;
    const sid = activeSessionId;

    const unsubscribe = apiClient.subscribeSessionStream(sid, {
      onReconnect: () => {
        // 断线重连时自动补拉历史事件与快照，避免漏事件
        void loadSessionDetail(sid);
      },
      onTurnStarted: (p) => {
        streamFirstDeltaAtRef.current = null;
        streamDeltaCharsRef.current = 0;
        streamLastEstimateAtRef.current = 0;
        streamHasServerMetricsRef.current = false;
        setStreamingTurnId(p.turnId);
        const turnHarness = p.harnessId ? normalizeHarnessId(p.harnessId) : undefined;
        setChatEntries((prev) => {
          if (prev.some((e) => e.turnId === p.turnId && e.role === "assistant")) {
            return prev.map((e) =>
              e.turnId === p.turnId && e.role === "assistant"
                ? {
                    ...e,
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
      onHarnessSwitched: (p) => {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === p.sessionId
              ? {
                  ...s,
                  activeHarness: p.toHarness,
                  ...(p.modelId ? { activeModel: p.modelId } : {})
                }
              : s
          )
        );
        if (activeSessionIdRef.current === p.sessionId) {
          setDraftHarnessId(p.toHarness);
          if (p.toHarness !== "creaone-native" && p.modelId) {
            setHarnessModelsMap((prev) => ({ ...prev, [p.toHarness]: p.modelId! }));
          }
          const fromLabel = resolveHarnessDisplayMeta(p.fromHarness, harnessesRef.current).shortLabel;
          const toLabel = resolveHarnessDisplayMeta(p.toHarness, harnessesRef.current).shortLabel;
          setChatEntries((prev) => {
            const last = prev[prev.length - 1];
            if (
              last &&
              last.type === "harness_switched" &&
              last.harnessSwitch?.fromHarness === p.fromHarness &&
              last.harnessSwitch?.toHarness === p.toHarness &&
              last.harnessSwitch?.handoffMode === p.handoffMode &&
              last.harnessSwitch?.modelId === p.modelId
            ) {
              return prev;
            }
            return [
              ...prev,
              {
                id: `harness-switch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                role: "system",
                type: "harness_switched",
                content: `引擎已从「${fromLabel}」切换至「${toLabel}」`,
                harnessSwitch: {
                  fromHarness: p.fromHarness,
                  toHarness: p.toHarness,
                  modelId: p.modelId,
                  handoffMode: p.handoffMode
                },
                toolCalls: [],
                approvals: [],
                createdAt: new Date().toISOString()
              }
            ];
          });
        }
      },
      onCheckpointCreated: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionEvents((prev) => {
          const nextSeq = prev.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
          return [
            ...prev,
            {
              id: `sse-cp-${p.checkpoint.id}-${nextSeq}`,
              sessionId: p.sessionId,
              seq: nextSeq,
              role: "tool",
              type: "checkpoint_created",
              payload: p as unknown as Record<string, unknown>,
              createdAt: p.checkpoint.createdAt || new Date().toISOString()
            }
          ];
        });
        setCheckpoints((prev) => {
          const idx = prev.findIndex((c) => c.id === p.checkpoint.id);
          if (idx >= 0) {
            return prev.map((c) => (c.id === p.checkpoint.id ? p.checkpoint : c));
          }
          return [p.checkpoint, ...prev];
        });
        setRightTab("diff");
        void apiClient
          .listCheckpoints(sid)
          .then((list) => {
            if (activeSessionIdRef.current === sid) setCheckpoints(list);
          })
          .catch(() => {});
      },
      onTextDelta: (p) => {
        bumpLocalStreamRate(sid, p.delta.length);
        setChatEntries((prev) => {
          const exists = prev.some((e) => e.turnId === p.turnId && e.role === "assistant");
          if (!exists) {
            return [
              ...prev,
              {
                id: `turn-${p.turnId}`,
                role: "assistant",
                turnId: p.turnId,
                content: p.delta,
                toolCalls: [],
                subagents: [],
                approvals: [],
                isStreaming: true
              }
            ];
          }
          return prev.map((e) =>
            e.turnId === p.turnId && e.role === "assistant"
              ? { ...e, content: e.content + p.delta, isStreaming: true }
              : e
          );
        });
      },
      onReasoningDelta: (p) => {
        bumpLocalStreamRate(sid, p.delta.length);
        setChatEntries((prev) =>
          prev.map((e) =>
            e.turnId === p.turnId && e.role === "assistant"
              ? { ...e, reasoning: (e.reasoning ?? "") + p.delta, isStreaming: true }
              : e
          )
        );
      },
      onToolCall: (p) => {
        setChatEntries((prev) =>
          prev.map((e) => {
            if (e.turnId !== p.turnId || e.role !== "assistant") return e;
            if (e.toolCalls.some((t) => t.callId === p.callId)) return e;
            return {
              ...e,
              toolCalls: [
                ...e.toolCalls,
                {
                  callId: p.callId,
                  toolName: p.toolName,
                  args: p.args ?? {},
                  riskLevel: p.riskLevel,
                  status: "running"
                }
              ]
            };
          })
        );
      },
      onToolResult: (p) => {
        setSessionEvents((prev) => {
          const nextSeq = (prev.reduce((max, item) => Math.max(max, item.seq), 0)) + 1;
          return [
            ...prev,
            {
              id: `sse-tr-${p.callId}-${nextSeq}`,
              sessionId: p.sessionId,
              seq: nextSeq,
              role: "tool",
              type: "tool_result",
              payload: p as unknown as Record<string, unknown>,
              createdAt: new Date().toISOString()
            }
          ];
        });
        if (p.toolName === "mcp_upsert" && p.ok) {
          void apiClient
            .listMcpServers()
            .then((list) => setMcpServers(list))
            .catch(() => {});
        }
        setChatEntries((prev) =>
          prev.map((e) => {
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
                        durationMs: p.durationMs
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
                    durationMs: p.durationMs
                  }
                ];
            return { ...e, toolCalls: nextCalls };
          })
        );
      },
      onApprovalRequired: (p) => {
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
        setChatEntries((prev) =>
          prev.map((e) => {
            if (e.turnId !== p.turnId || e.role !== "assistant") return e;
            return {
              ...e,
              approvals: e.approvals.map((a) =>
                a.approvalId === p.approvalId
                  ? { ...a, status: p.decision, submitting: false }
                  : a
              )
            };
          })
        );
      },
      onSnapshotCreated: (p) => {
        setSessionEvents((prev) => {
          const nextSeq = (prev.reduce((max, item) => Math.max(max, item.seq), 0)) + 1;
          return [
            ...prev,
            {
              id: `sse-snap-${p.snapshot.id}-${nextSeq}`,
              sessionId: p.sessionId,
              seq: nextSeq,
              role: "tool",
              type: "snapshot_created",
              payload: p as unknown as Record<string, unknown>,
              createdAt: new Date().toISOString()
            }
          ];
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
        setRightTab("diff");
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
      onTurnMetrics: (p) => {
        if (p.stats.tokensPerSec > 0) {
          streamHasServerMetricsRef.current = true;
        }
        setSessionStatsMap((prev) => ({
          ...prev,
          [p.sessionId]: p.stats
        }));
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
          setRightTab("table");
          pushToast(`已生成表格预览「${normalized.title}」`);
        } else if (p.kind === "review") {
          const normalized = normalizeReviewChecklistPayload(
            p.payload as unknown as Record<string, unknown>,
            `rev-sse-${Date.now()}`
          );
          setReviewChecklists((prev) => [...prev, normalized]);
          setRightTab("review");
          pushToast(`已生成评审清单「${normalized.title}」`);
        }
      },
      onSubagentStarted: (p) => {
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
                subagents: [item],
                approvals: [],
                isStreaming: true
              }
            ];
          }
          return prev.map((e) => {
            if (e.turnId !== p.turnId || e.role !== "assistant") return e;
            const current = e.subagents ?? [];
            if (current.some((s) => s.subagentId === p.subagentId)) return e;
            return { ...e, subagents: [...current, item] };
          });
        });
      },
      onSubagentCompleted: (p) => {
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
                        status: p.ok ? ("done" as const) : ("error" as const),
                        ok: p.ok,
                        summary: p.summary,
                        durationMs: p.durationMs
                      }
                    : s
                )
              : [
                  ...current,
                  {
                    subagentId: p.subagentId,
                    role: p.role,
                    task: "",
                    status: p.ok ? ("done" as const) : ("error" as const),
                    ok: p.ok,
                    summary: p.summary,
                    durationMs: p.durationMs
                  }
                ];
            return { ...e, subagents: nextSubs };
          })
        );
      },
      onTurnCompleted: (p) => {
        setStreamingTurnId((cur) => (cur === p.turnId ? null : cur));
        if (p.stats) {
          if (p.stats.tokensPerSec > 0) {
            streamHasServerMetricsRef.current = true;
          }
          setSessionStatsMap((prev) => ({
            ...prev,
            [p.sessionId]: p.stats!
          }));
        }
        setChatEntries((prev) =>
          prev.map((e) =>
            e.turnId === p.turnId && e.role === "assistant"
              ? {
                  ...e,
                  isStreaming: false,
                  finishReason: p.finishReason,
                  ...(p.stepLimitReached ? { stepLimitReached: true } : {})
                }
              : e
          )
        );
        // 刷新会话列表更新时间与右侧快照（使用 ref 读取搜索词，避免 SSE 依赖 searchQuery 触发重连）
        void apiClient
          .listSessions({ q: searchQueryRef.current.trim() || undefined })
          .then((list) => {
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
      },
      onTurnError: (p) => {
        setStreamingTurnId((cur) => (cur === p.turnId ? null : cur));
        setChatEntries((prev) =>
          prev.map((e) =>
            e.turnId === p.turnId && e.role === "assistant"
              ? { ...e, isStreaming: false, errorMessage: p.message }
              : e
          )
        );
        pushToast(p.message, "error");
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
      onTaskDispatched: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => applyTaskDispatched(prev, p));
      },
      onTaskProgress: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => applyTaskProgress(prev, {}, p).tasks);
        setTaskProgressMap((prev) => applyTaskProgress([], prev, p).progressMap);
      },
      onTaskCompleted: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => applyTaskCompleted(prev, p));
      },
      onWorktreeReady: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionTasks((prev) => applyWorktreeReady(prev, p));
        if (p.filesCount > 0) {
          setRightTab("diff");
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
      onWorkflowUpdated: (p) => {
        if (activeSessionIdRef.current !== p.sessionId) return;
        setSessionWorkflows((prev) => upsertWorkflowRun(prev, p.run));
        if (
          (p.run.checkpointIds && p.run.checkpointIds.length > 0) ||
          p.run.status === "completed" ||
          p.run.status === "halted"
        ) {
          void apiClient
            .listCheckpoints(sid)
            .then((list) => {
              if (activeSessionIdRef.current === sid) setCheckpoints(list);
            })
            .catch(() => {});
        }
      }
    });

    return () => {
      unsubscribe();
    };
  }, [activeSessionId, runtimeStatus, loadSessionDetail, pushToast, bumpLocalStreamRate, mergeSessionsStats]);

  /** 应用启动并连接 Runtime 后按配置异步静默检查一次更新（失败静默不弹窗） */
  useEffect(() => {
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
        if (res.hasUpdate) {
          setUpdateBannerDismissed(false);
        }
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
    void apiClient
      .listMemories(activeWorkspaceId ?? undefined)
      .then(setMemories)
      .catch(() => {});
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

  const activeHarnessInfo = useMemo<HarnessInfo>(
    () =>
      harnesses.find((h) => h.id === activeHarness) ??
      DEFAULT_HARNESS_LIST.find((h) => h.id === activeHarness) ??
      DEFAULT_HARNESS_LIST[0],
    [harnesses, activeHarness]
  );

  const selectedHarnessModelId = useMemo(() => {
    if (activeHarness === "creaone-native") {
      return parseModelKey(selectedModelKey)?.modelId ?? "";
    }
    const preferred =
      harnessModelsMap[activeHarness] ??
      (activeSession?.activeHarness === activeHarness ? activeSession.activeModel : undefined);
    return resolveHarnessEffectiveModel(activeHarnessInfo, preferred);
  }, [activeHarness, activeHarnessInfo, activeSession, harnessModelsMap, selectedModelKey]);

  const setSelectedHarnessModelId = useCallback((harnessId: HarnessId, modelId: string) => {
    setHarnessModelsMap((prev) => ({ ...prev, [harnessId]: modelId }));
  }, []);

  /** 当前选中模型的上下文窗口上限（兼顾内置供应商与外部引擎探测模型） */
  const currentModelContextWindow = useMemo(() => {
    if (activeHarness !== "creaone-native") {
      const matched = activeHarnessInfo.models.find((m) => m.id === selectedHarnessModelId);
      return resolveModelContextWindow(selectedHarnessModelId || activeHarness, matched?.contextWindow);
    }
    const parsed = parseModelKey(selectedModelKey);
    if (!parsed) return 128000;
    const magpieInfo = magpieStatus?.models.find((m) => m.id === parsed.modelId);
    const explicitWindow =
      magpieInfo?.contextWindow ??
      discoveredContextWindows[selectedModelKey] ??
      discoveredContextWindows[parsed.modelId];
    return resolveModelContextWindow(parsed.modelId, explicitWindow);
  }, [activeHarness, activeHarnessInfo, selectedHarnessModelId, selectedModelKey, magpieStatus, discoveredContextWindows]);

  /** 当前活跃会话的实时遥测统计 */
  const sessionStats = useMemo<SessionStats>(() => {
    const raw =
      (activeSessionId ? sessionStatsMap[activeSessionId] : undefined) ??
      activeSession?.stats;
    if (!raw) {
      return createEmptySessionStats(currentModelContextWindow);
    }
    const effectiveWindow =
      raw.rounds === 0 && raw.steps === 0 && raw.lastContextTokens === 0
        ? currentModelContextWindow
        : raw.contextWindow > 0
          ? raw.contextWindow
          : currentModelContextWindow;
    return {
      ...raw,
      contextWindow: effectiveWindow
    };
  }, [activeSessionId, sessionStatsMap, activeSession, currentModelContextWindow]);

  /** 选择会话 */
  const selectSession = useCallback(
    async (sessionId: string) => {
      const target = sessions.find((s) => s.id === sessionId);
      if (!target) return;
      setActiveSessionId(target.id);
      setActiveWorkspaceId(target.workspaceId);
      setActiveScene(target.scene);
      setActivePermissionMode(normalizePermissionMode(target.permissionMode));
      setRightTab(resolveSceneMeta(target.scene, scenesRef.current).defaultRightTab);
      setCollapsedSpaces((prev) => ({ ...prev, [target.workspaceId]: false }));
      setCacheDirty(false);
      await loadSessionDetail(target.id);
    },
    [sessions, loadSessionDetail]
  );

  /** 选择工作空间 */
  const selectWorkspace = useCallback(
    async (workspaceId: string) => {
      const ws = workspaces.find((w) => w.id === workspaceId);
      if (!ws) return;
      setActiveWorkspaceId(ws.id);
      setCollapsedSpaces((prev) => ({ ...prev, [ws.id]: false }));
      const firstSess = sessions.find((s) => s.workspaceId === ws.id);
      if (firstSess) {
        await selectSession(firstSess.id);
      } else {
        setActiveSessionId(null);
        const nextScene: SceneType = ws.kind === "personal" ? "office" : "coding";
        setActiveScene(nextScene);
        setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
        setRightTab(resolveSceneMeta(nextScene, scenesRef.current).defaultRightTab);
        resetActiveSessionData();
      }
    },
    [workspaces, sessions, selectSession, resetActiveSessionData]
  );

  /** 创建工作空间 */
  const createWorkspace = useCallback(
    async (input: CreateWorkspaceInput): Promise<Workspace | null> => {
      try {
        const created = await apiClient.createWorkspace(input);
        setWorkspaces((prev) => [created, ...prev]);
        setActiveWorkspaceId(created.id);
        setActiveSessionId(null);
        const nextScene: SceneType = created.kind === "personal" ? "office" : "coding";
        setActiveScene(nextScene);
        setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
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
    [pushToast, resetActiveSessionData]
  );

  /** 删除工作空间 */
  const deleteWorkspace = useCallback(
    async (id: string) => {
      try {
        await apiClient.deleteWorkspace(id);
        setWorkspaces((prev) => {
          const rest = prev.filter((w) => w.id !== id);
          if (activeWorkspaceId === id) {
            const nextWs = rest[0] ?? null;
            setActiveWorkspaceId(nextWs?.id ?? null);
          }
          return rest;
        });
        setSessions((prev) => {
          const rest = prev.filter((s) => s.workspaceId !== id);
          if (activeSessionId && !rest.some((s) => s.id === activeSessionId)) {
            setActiveSessionId(rest[0]?.id ?? null);
            if (rest[0]) {
              setActiveScene(rest[0].scene);
              setActivePermissionMode(normalizePermissionMode(rest[0].permissionMode));
              void loadSessionDetail(rest[0].id);
            } else {
              setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
              resetActiveSessionData();
            }
          }
          return rest;
        });
        pushToast("已删除工作空间");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除工作空间失败";
        pushToast(msg, "error");
      }
    },
    [activeWorkspaceId, activeSessionId, loadSessionDetail, pushToast, resetActiveSessionData]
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
      const targetScene = scene ?? (ws?.kind === "personal" ? "office" : activeScene);
      const targetPermissionMode = resolveNewSessionPermissionMode({
        activeSessionId,
        activePermissionMode,
        explicitPermissionMode: permissionMode
      });
      try {
        const created = await apiClient.createSession({
          workspaceId: targetWsId,
          scene: targetScene,
          ...(targetPermissionMode ? { permissionMode: targetPermissionMode } : {})
        });
        setSessions((prev) => [created, ...prev]);
        setActiveWorkspaceId(created.workspaceId);
        setActiveSessionId(created.id);
        setActiveScene(created.scene);
        setActivePermissionMode(normalizePermissionMode(created.permissionMode));
        setRightTab(resolveSceneMeta(created.scene, scenesRef.current).defaultRightTab);
        setCollapsedSpaces((prev) => ({ ...prev, [created.workspaceId]: false }));
        resetActiveSessionData();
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
      pushToast,
      resetActiveSessionData
    ]
  );

  /** 删除会话 */
  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await apiClient.deleteSession(sessionId);
        setSessions((prev) => {
          const rest = prev.filter((s) => s.id !== sessionId);
          if (activeSessionId === sessionId) {
            const next = rest[0] ?? null;
            setActiveSessionId(next?.id ?? null);
            if (next) {
              setActiveScene(next.scene);
              setActivePermissionMode(normalizePermissionMode(next.permissionMode));
              void loadSessionDetail(next.id);
            } else {
              setActivePermissionMode(normalizeDefaultPermissionMode(agentConfigRef.current.defaultPermissionMode));
              resetActiveSessionData();
            }
          }
          return rest;
        });
        pushToast("已删除会话");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除会话失败";
        pushToast(msg, "error");
      }
    },
    [activeSessionId, loadSessionDetail, pushToast, resetActiveSessionData]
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

  /** 切换当前会话权限模式并持久化（按会话生效，绝不污染全局默认） */
  const switchPermissionMode = useCallback(
    async (mode: PermissionMode) => {
      const prevMode = activePermissionMode;
      setActivePermissionMode(mode);
      const meta = resolvePermissionModeMeta(mode);
      if (activeSessionId) {
        try {
          const updated = await apiClient.updateSession(activeSessionId, { permissionMode: mode });
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          setActivePermissionMode(normalizePermissionMode(updated.permissionMode));
          pushToast(
            mode === "full"
              ? "已为当前会话开启完整访问权限（仍受命令与路径级安全护栏约束）"
              : `当前会话已切换为「${meta.shortLabel}」模式`
          );
        } catch (err) {
          setActivePermissionMode(prevMode);
          const msg = err instanceof Error ? err.message : "切换会话权限模式失败";
          pushToast(msg, "error");
        }
      } else {
        pushToast(
          mode === "full"
            ? "已为即将创建的新对话开启完整访问权限（仍受命令与路径级安全护栏约束）"
            : `已选择「${meta.shortLabel}」权限模式`
        );
      }
    },
    [activePermissionMode, activeSessionId, pushToast]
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

  /** 保存 Agent 单轮步数上限与新会话默认权限模式等配置 */
  const saveAgentConfig = useCallback(
    async (input: Partial<AgentRuntimeConfig>): Promise<AgentRuntimeConfig | null> => {
      try {
        const saved = await apiClient.saveAgentConfig(input);
        const normalized: AgentRuntimeConfig = {
          maxModelSteps: saved.maxModelSteps,
          defaultPermissionMode: normalizeDefaultPermissionMode(saved.defaultPermissionMode)
        };
        agentConfigRef.current = normalized;
        setAgentConfig(normalized);
        if (!activeSessionIdRef.current && input.defaultPermissionMode !== undefined) {
          setActivePermissionMode(normalized.defaultPermissionMode);
        }
        if (input.defaultPermissionMode !== undefined && input.maxModelSteps === undefined) {
          const meta = resolvePermissionModeMeta(normalized.defaultPermissionMode);
          pushToast(`已将新会话默认权限模式设为「${meta.shortLabel}」`);
        } else {
          pushToast(`已更新单轮工具调用上限为 ${normalized.maxModelSteps} 步`);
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

  const addAttachedFiles = useCallback((files: string[]) => {
    setAttachedFiles((prev) => {
      const merged = new Set(prev);
      for (const f of files) {
        const trimmed = f.trim();
        if (trimmed) merged.add(trimmed);
      }
      return Array.from(merged);
    });
  }, []);

  const removeAttachedFile = useCallback((file: string) => {
    setAttachedFiles((prev) => prev.filter((f) => f !== file));
  }, []);

  /** 发送消息并触发 Agent Loop */
  const sendMessage = useCallback(
    async (rawContent: string): Promise<boolean> => {
      const content = rawContent.trim();
      if (!content) return false;
      if (hasActiveWorkflowRun(sessionWorkflows, activeSessionId)) {
        pushToast("当前会话存在活跃的多 Agent 闭环流水线，请先完成确认或中止后再发送普通对话", "error");
        return false;
      }

      let targetSessionId = activeSessionId;
      if (!targetSessionId) {
        const created = await createSession(activeWorkspaceId ?? undefined, activeScene, activePermissionMode);
        if (!created) return false;
        targetSessionId = created.id;
      }

      const modelParsed = parseModelKey(selectedModelKey);
      const currentHarness = activeHarness;
      const effectiveModelId =
        currentHarness === "creaone-native"
          ? modelParsed?.modelId
          : selectedHarnessModelId || undefined;
      const effectiveProviderId =
        currentHarness === "creaone-native" ? modelParsed?.providerId : undefined;
      const currentFiles = [...attachedFiles];
      const skillObj = skills.find((s) => s.id === selectedSkillId && s.enabled);
      const skillIds = skillObj ? [skillObj.id] : undefined;

      // 乐观展示用户消息
      const optimisticId = `user-opt-${Date.now()}`;
      setChatEntries((prev) => [
        ...prev,
        {
          id: optimisticId,
          role: "user",
          content,
          attachedFiles: currentFiles.length > 0 ? currentFiles : undefined,
          skillNames: skillObj ? [skillObj.name] : undefined,
          toolCalls: [],
          approvals: [],
          createdAt: new Date().toISOString()
        }
      ]);
      setAttachedFiles([]);

      try {
        const res = await apiClient.sendMessage(targetSessionId, {
          content,
          scene: activeScene,
          permissionMode: activePermissionMode,
          providerId: effectiveProviderId,
          modelId: effectiveModelId,
          harnessId: currentHarness,
          skillIds,
          attachedFiles: currentFiles.length > 0 ? currentFiles : undefined
        });
        setStreamingTurnId(res.turnId);
        // 预先确保存在对应的助手响应卡片（避免首包到达前出现空白等待）
        setChatEntries((prev) => {
          if (prev.some((e) => e.turnId === res.turnId && e.role === "assistant")) return prev;
          return [
            ...prev,
            {
              id: `turn-${res.turnId}`,
              role: "assistant",
              turnId: res.turnId,
              content: "",
              modelId: effectiveModelId,
              harnessId: currentHarness,
              scene: activeScene,
              toolCalls: [],
              approvals: [],
              isStreaming: true
            }
          ];
        });
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "发送消息失败";
        pushToast(msg, "error");
        setChatEntries((prev) => prev.filter((e) => e.id !== optimisticId));
        return false;
      }
    },
    [
      activeHarness,
      activeSessionId,
      activeWorkspaceId,
      activeScene,
      activePermissionMode,
      attachedFiles,
      createSession,
      pushToast,
      selectedHarnessModelId,
      selectedModelKey,
      selectedSkillId,
      sessionWorkflows,
      skills
    ]
  );

  /** 中断当前流式执行 */
  const abortGeneration = useCallback(async () => {
    if (!activeSessionId) return;
    try {
      await apiClient.abortSession(activeSessionId);
      setStreamingTurnId(null);
      setChatEntries((prev) =>
        prev.map((e) =>
          e.isStreaming ? { ...e, isStreaming: false, finishReason: "aborted" } : e
        )
      );
      pushToast("已请求中断当前生成与工具执行");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "中断请求失败";
      pushToast(msg, "error");
    }
  }, [activeSessionId, pushToast]);

  /** 处理 L2/L3 风险审批 */
  const resolveApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision, reason?: string) => {
      setChatEntries((prev) =>
        prev.map((e) => ({
          ...e,
          approvals: e.approvals.map((a) =>
            a.approvalId === approvalId ? { ...a, submitting: true } : a
          )
        }))
      );
      try {
        await apiClient.resolveApproval(approvalId, { decision, reason });
        setChatEntries((prev) =>
          prev.map((e) => ({
            ...e,
            approvals: e.approvals.map((a) =>
              a.approvalId === approvalId ? { ...a, status: decision, submitting: false } : a
            )
          }))
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "提交审批结果失败";
        pushToast(msg, "error");
        setChatEntries((prev) =>
          prev.map((e) => ({
            ...e,
            approvals: e.approvals.map((a) =>
              a.approvalId === approvalId ? { ...a, submitting: false } : a
            )
          }))
        );
      }
    },
    [pushToast]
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
      setSnapshots(list);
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
    async (snapshotId: string, force = false): Promise<{ conflict?: boolean; message?: string }> => {
      try {
        await apiClient.revertSnapshot(snapshotId, force);
        await refreshSnapshots();
        pushToast("已从写入前快照恢复文件");
        return {};
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40901 || err.status === 409)) {
          return { conflict: true, message: err.message };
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
    async (turnId: string, force = false): Promise<{ conflict?: boolean; message?: string }> => {
      if (!activeSessionId) return {};
      try {
        await apiClient.revertTurn(activeSessionId, turnId, force);
        await Promise.all([refreshSnapshots(), refreshCheckpoints()]);
        pushToast("已整轮撤销本轮修改的所有文件");
        return {};
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40901 || err.status === 409)) {
          return { conflict: true, message: err.message };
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
      force = false
    ): Promise<{ conflict?: boolean; message?: string }> => {
      if (!activeSessionId) return {};
      try {
        await apiClient.revertCheckpoint(activeSessionId, checkpointId, {
          ...(filePath ? { filePath } : {}),
          force
        });
        await refreshCheckpoints();
        pushToast(filePath ? `已回滚文件 ${filePath}` : "已整轮回滚 Git Checkpoint 修改");
        return {};
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40901 || err.status === 409)) {
          return { conflict: true, message: err.message };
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
      force = false
    ): Promise<{ conflict?: boolean; message?: string; merged?: boolean }> => {
      if (!activeSessionId) return {};
      try {
        const res = await apiClient.mergeSessionTask(activeSessionId, taskId, { force });
        setSessionTasks((prev) =>
          applyTaskMerged(prev, {
            sessionId: activeSessionId,
            taskId,
            mergedFiles: res.mergedFiles,
            checkpointId: res.checkpointId,
            task: res.task
          })
        );
        if (res.checkpointId || res.mergedFiles.length > 0) {
          await refreshCheckpoints();
        }
        pushToast(`已将「${res.task.role}」的 ${res.mergedFiles.length} 个文件改动合并到主工作区`);
        return { merged: res.merged };
      } catch (err) {
        if (err instanceof ApiError && (err.code === 40901 || err.status === 409)) {
          return { conflict: true, message: err.message };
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
        pushToast(`已丢弃「${res.task.role}」的 Worktree 改动并清理隔离工作树`);
        return res.discarded;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "丢弃 Worktree 改动失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [activeSessionId, pushToast]
  );

  /* -------------------- 多 Agent Harness 控制面动作 -------------------- */

  /** 刷新引擎状态列表 */
  const refreshHarnesses = useCallback(async (): Promise<HarnessInfo[]> => {
    try {
      const list = await apiClient.listHarnesses();
      setHarnesses(list);
      setDraftHarnessId((cur) =>
        cur !== "creaone-native" && !list.some((h) => h.id === cur) ? "creaone-native" : cur
      );
      return list;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取 Agent 引擎列表失败";
      pushToast(msg, "error");
      return [];
    }
  }, [pushToast]);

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
        const [latestHarnesses, latestSessions] = await Promise.all([
          apiClient.listHarnesses().catch(() => null),
          apiClient.listSessions({ q: searchQueryRef.current.trim() || undefined }).catch(() => null)
        ]);
        if (latestHarnesses && latestHarnesses.length > 0) {
          setHarnesses(latestHarnesses);
        } else {
          setHarnesses((prev) => prev.filter((h) => h.id !== id));
        }
        if (latestSessions) {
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
    async (id: HarnessId): Promise<HarnessInfo | null> => {
      setProbingHarnessId(id);
      try {
        const info = await apiClient.probeHarness(id);
        setHarnesses((prev) => {
          const exists = prev.some((h) => h.id === info.id);
          return exists ? prev.map((h) => (h.id === info.id ? info : h)) : [...prev, info];
        });
        if (info.available && info.authenticated) {
          pushToast(`${info.name} 检测就绪${info.version ? `（v${info.version}）` : ""}`);
        } else if (info.available) {
          pushToast(`${info.name} 已检测到 CLI，但尚未登录认证：${info.reason || "请先完成登录"}`, "info");
        } else {
          pushToast(info.reason || `${info.name} 当前不可用`, "error");
        }
        return info;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "探测 Agent 引擎失败";
        pushToast(msg, "error");
        return null;
      } finally {
        setProbingHarnessId((cur) => (cur === id ? null : cur));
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

  /** 切换当前会话 Master 执行引擎 */
  const switchSessionHarness = useCallback(
    async (harnessId: HarnessId, modelId?: string): Promise<boolean> => {
      if (streamingTurnId !== null) {
        pushToast("当前轮次正在执行中，请先停止生成后再切换引擎", "error");
        return false;
      }

      const targetInfo = harnesses.find((h) => h.id === harnessId);
      const parsedNative = parseModelKey(selectedModelKey);
      const resolvedModelId =
        modelId ??
        (harnessId === "creaone-native"
          ? parsedNative?.modelId
          : resolveHarnessEffectiveModel(targetInfo, harnessModelsMap[harnessId]));
      const resolvedProviderId = harnessId === "creaone-native" ? parsedNative?.providerId : undefined;

      if (!activeSessionId) {
        setDraftHarnessId(harnessId);
        if (harnessId !== "creaone-native" && resolvedModelId) {
          setHarnessModelsMap((prev) => ({ ...prev, [harnessId]: resolvedModelId }));
        }
        const label = resolveHarnessDisplayMeta(harnessId, harnesses).shortLabel;
        pushToast(`已选择执行引擎「${label}」，发送消息后生效`);
        return true;
      }

      setSwitchingHarness(true);
      try {
        const res = await apiClient.switchSessionHarness(activeSessionId, {
          harnessId,
          ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
          ...(resolvedProviderId ? { providerId: resolvedProviderId } : {})
        });
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        setDraftHarnessId(harnessId);
        if (harnessId !== "creaone-native" && resolvedModelId) {
          setHarnessModelsMap((prev) => ({ ...prev, [harnessId]: resolvedModelId }));
        }
        const toLabel = resolveHarnessDisplayMeta(res.toHarness, harnesses).shortLabel;
        if (res.switched) {
          pushToast(`已切换会话引擎为「${toLabel}」`);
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
    [activeSessionId, harnessModelsMap, harnesses, pushToast, selectedModelKey, streamingTurnId]
  );

  /** 刷新编排预设、全局配置与引擎最新探测状态 */
  const refreshOrchestrationConfig = useCallback(async () => {
    try {
      const [presets, profile, harnessList] = await Promise.all([
        apiClient.listOrchestrationPresets().catch(() => null),
        apiClient.getOrchestrationProfile().catch(() => null),
        apiClient.listHarnesses().catch(() => null)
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
    } catch {
      // 刷新失败时保留现有缓存配置
    }
  }, []);

  /** 更新并持久化全局多 Agent 编排配置 */
  const updateOrchestrationProfile = useCallback(
    async (patch: OrchestrationProfilePatch): Promise<OrchestrationProfile | null> => {
      try {
        const updated = await apiClient.patchOrchestrationProfile(patch);
        const normalized = normalizeOrchestrationProfile(updated);
        setOrchestrationProfile(normalized);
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
        setSessionWorkflows((prev) => upsertWorkflowRun(prev, run));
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
      createSession,
      pushToast,
      sessionWorkflows,
      streamingTurnId
    ]
  );

  /** 审批规划结果（确认继续、补充意见重规划或取消） */
  const approveWorkflow = useCallback(
    async (runId: string, input: ApproveWorkflowInput): Promise<WorkflowRun | null> => {
      try {
        const run = await apiClient.approveWorkflow(runId, input);
        setSessionWorkflows((prev) => upsertWorkflowRun(prev, run));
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
    [pushToast]
  );

  /** 中止运行中或等待中的流水线并清理残留 Worktree */
  const abortWorkflow = useCallback(
    async (runId: string): Promise<boolean> => {
      try {
        const res = await apiClient.abortWorkflow(runId);
        setSessionWorkflows((prev) => upsertWorkflowRun(prev, res.run));
        pushToast(res.aborted ? "已中止编排流水线并清理临时 Worktree" : "流水线当前已结束");
        return res.aborted;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "中止编排流水线失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [pushToast]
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

  /** 切换评审清单条目勾选状态 */
  const toggleReviewItem = useCallback((checklistIndex: number, itemId: string) => {
    setReviewChecklists((prev) =>
      prev.map((list, idx) =>
        idx !== checklistIndex
          ? list
          : {
              ...list,
              items: list.items.map((item) =>
                item.id === itemId ? { ...item, done: !item.done } : item
              )
            }
      )
    );
  }, []);

  /** 手动向评审清单追加复核条目（无现有清单时自动初始化一份） */
  const addReviewItem = useCallback(
    (checklistIndex: number, level: ReviewItemLevel, text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const newItem: ReviewChecklistItem = {
        id: `chk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        level,
        text: trimmed,
        done: false
      };
      setReviewChecklists((prev) => {
        if (prev.length === 0) {
          return [
            {
              kind: "review",
              title: activeSession?.title ? `${activeSession.title} · 评审复核清单` : "需求评审复核清单",
              summary: "人工与 Agent 协同复核清单",
              items: [newItem]
            }
          ];
        }
        return prev.map((list, idx) =>
          idx === checklistIndex ? { ...list, items: [...list.items, newItem] } : list
        );
      });
      pushToast("已追加复核检查项");
    },
    [activeSession?.title, pushToast]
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
        pushToast(`已导出 Excel：${res.filePath}`);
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
        pushToast(`已导出 Word 报告：${res.filePath}`);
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
        if (res.ok) {
          pushToast(`连通测试成功 (${res.latencyMs}ms)：${res.replyPreview}`);
        } else {
          pushToast("模型连通测试返回异常", "error");
        }
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "连通测试失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
  );

  /** 实时拉取可用模型 ID 列表（同时透传并缓存发现返回的 contextWindow） */
  const discoverModels = useCallback(
    async (input: DiscoverModelsInput): Promise<DiscoverModelsResult | null> => {
      try {
        const res = await apiClient.discoverModels(input);
        const updates: Record<string, number> = {};
        for (const item of res.models) {
          if (typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow) && item.contextWindow > 0) {
            const rounded = Math.round(item.contextWindow);
            updates[item.id] = rounded;
            if (input.providerId) {
              updates[buildModelKey(input.providerId, item.id)] = rounded;
            }
          }
        }
        if (Object.keys(updates).length > 0) {
          setDiscoveredContextWindows((prev) => {
            const next = { ...prev, ...updates };
            try {
              localStorage.setItem(DISCOVERED_CTX_STORAGE_KEY, JSON.stringify(next));
            } catch {
              // 忽略存储配额错误
            }
            return next;
          });
        }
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
    [pushToast]
  );

  /** 探测本机 Magpie 网关状态与可用路由清单 */
  const refreshMagpieStatus = useCallback(
    async (silent = false): Promise<MagpieStatusData | null> => {
      try {
        const status = await apiClient.getMagpieStatus();
        setMagpieStatus(status);
        if (!silent) {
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
    [pushToast]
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
    [activeWorkspaceId, loadGlobalConfigs, pushToast, selectedModelKey]
  );

  /** 新增或更新 MCP 服务 */
  const upsertMcpServer = useCallback(
    async (input: UpsertMcpServerInput): Promise<boolean> => {
      try {
        const saved = await apiClient.upsertMcpServer(input);
        setMcpServers((prev) => {
          const exists = prev.some((s) => s.id === saved.id);
          return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev];
        });
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`已保存 MCP 服务「${saved.name}」`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "保存 MCP 服务失败";
        pushToast(msg, "error");
        return false;
      }
    },
    [chatEntries.length, pushToast]
  );

  /** 启停 MCP 服务 */
  const toggleMcpServer = useCallback(
    async (id: string, enabled: boolean) => {
      try {
        const updated = await apiClient.toggleMcpServer(id, enabled);
        setMcpServers((prev) => prev.map((s) => (s.id === id ? updated : s)));
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`${enabled ? "已启用" : "已停用"} MCP 服务：${updated.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "切换 MCP 服务状态失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, pushToast]
  );

  /** 删除 MCP 服务 */
  const deleteMcpServer = useCallback(
    async (id: string) => {
      try {
        await apiClient.deleteMcpServer(id);
        setMcpServers((prev) => prev.filter((s) => s.id !== id));
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast("已删除 MCP 服务");
      } catch (err) {
        const msg = err instanceof Error ? err.message : "删除 MCP 服务失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, pushToast]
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
        // 仅当当前选中的 Skill 已不存在或被停用时才清理选择态，保留内置/自定义 Skill 选中状态
        setSelectedSkillId((prev) => {
          if (!prev) return null;
          const kept = outcome.skills.find((s) => s.id === prev && s.enabled);
          return kept ? prev : null;
        });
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
    [activeWorkspaceId, pushToast]
  );

  /** 切换单个 Skill 的启用状态 */
  const toggleSkill = useCallback(
    async (id: string, enabled: boolean) => {
      try {
        const updated = await apiClient.updateSkillState(id, { enabled });
        setSkills((prev) => prev.map((s) => (s.id === id ? updated : s)));
        if (!enabled && selectedSkillId === id) {
          setSelectedSkillId(null);
        }
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`${enabled ? "已启用" : "已停用"} Skill：${updated.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "切换 Skill 状态失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, pushToast, selectedSkillId]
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
    setUpdateBannerDismissed(true);
  }, []);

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
          setUpdateBannerDismissed(false);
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

  const turnHarnessMap = useMemo(() => extractTurnHarnessMap(sessionEvents), [sessionEvents]);

  const deliveryCard = useMemo(
    () => deriveDeliveryCardState(sessionEvents, snapshots, checkpoints),
    [sessionEvents, snapshots, checkpoints]
  );

  const scopedSessionWorkflows = useMemo(
    () => filterWorkflowRunsBySession(sessionWorkflows, activeSessionId),
    [sessionWorkflows, activeSessionId]
  );

  const value: WorkbenchContextValue = {
    theme,
    osStyle,
    rightCollapsed,
    rightTab,
    settingsOpen,
    settingsTab,
    toggleTheme,
    toggleOsStyle,
    toggleRightPanel,
    setRightTab,
    openSettings,
    closeSettings,
    setSettingsTab,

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
    selectSession,
    createSession,
    deleteSession,
    switchScene,
    switchPermissionMode,

    chatEntries,
    loadingSessionData,
    isStreaming: streamingTurnId !== null,
    sessionStats,
    compactingSession,
    compactCurrentSession,
    attachedFiles,
    addAttachedFiles,
    removeAttachedFile,
    selectedSkillId,
    setSelectedSkillId,
    sendMessage,
    abortGeneration,
    resolveApproval,

    cacheDirty,
    refreshContextCache,

    snapshots,
    checkpoints,
    sessionTasks,
    taskProgressMap,
    turnHarnessMap,
    deliveryCard,
    refreshSnapshots,
    refreshCheckpoints,
    refreshSessionTasks,
    cancelAgentTask,
    mergeAgentTask,
    discardAgentTask,
    revertSingleSnapshot,
    revertTurnSnapshots,
    revertCheckpoint,
    tablePreviews,
    reviewChecklists,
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
    setSelectedHarnessModelId,
    refreshHarnesses,
    refreshAcpPresets,
    probeHarness,
    updateHarnessConfig,
    createAcpHarness,
    deleteAcpHarness,
    switchSessionHarness,

    orchestrationPresets,
    orchestrationProfile,
    sessionWorkflows: scopedSessionWorkflows,
    hasActiveWorkflow: hasActiveWorkflowRun(scopedSessionWorkflows),
    refreshOrchestrationConfig,
    updateOrchestrationProfile,
    preflightOrchestration,
    startWorkflow,
    approveWorkflow,
    abortWorkflow,
    exportWorkflowMarkdown,

    models,
    discoveredContextWindows,
    selectedModelKey,
    setSelectedModelKey,
    upsertModel,
    deleteModel,
    testModel,
    discoverModels,
    magpieStatus,
    refreshMagpieStatus,
    syncMagpieModels,
    mcpServers,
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
    memories,
    createMemory,
    deleteMemory,

    platformInfo,
    browserState,
    browserBusy,
    refreshBrowserState,
    openBrowserUrl,
    observeBrowser,
    actBrowser,
    toggleBrowserVisibility,
    resolveBrowserHandoff,
    clearWorkBrowserStorage,

    updateConfig,
    updateCheckResult,
    updateBannerDismissed,
    checkingUpdate,
    savingUpdateConfig,
    updateError,
    dismissUpdateBanner,
    saveUpdateConfig,
    checkAppUpdate,

    toasts,
    pushToast
  };

  return <WorkbenchContext.Provider value={value}>{children}</WorkbenchContext.Provider>;
};

/** 获取工作台状态 Hook */
export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) {
    throw new Error("useWorkbench 必须在 WorkbenchProvider 内部调用");
  }
  return ctx;
}
