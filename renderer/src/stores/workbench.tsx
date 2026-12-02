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
  SCENE_META,
  createEmptySessionStats,
  type ApprovalDecision,
  type ChatEntry,
  type CreateMemoryInput,
  type CreateWorkspaceInput,
  type DiscoverModelsInput,
  type DiscoverModelsResult,
  type ExtensionPlugin,
  type ExtensionSkill,
  type FileSnapshot,
  type HealthData,
  type MagpieStatusData,
  type McpServer,
  type MemoryItem,
  type ModelProvider,
  type RightTabType,
  type RuntimeConfig,
  type ScanSkillsResult,
  type SceneType,
  type Session,
  type SessionEventRecord,
  type SessionGroupMode,
  type SessionStats,
  type SettingsTabType,
  type SyncMagpieInput,
  type TestMcpServerResult,
  type ToastMessage,
  type UpsertMcpServerInput,
  type UpsertModelProviderInput,
  type UpsertSkillInput,
  type Workspace
} from "../types/contract";
import { refreshSkillsAfterScan } from "../utils/skills";
import { resolveModelContextWindow } from "../utils/telemetry";

/** 归并历史事件记录为聊天消息流条目 */
function projectEventsToChatEntries(events: SessionEventRecord[]): ChatEntry[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const entries: ChatEntry[] = [];
  const turnEntryMap = new Map<string, ChatEntry>();

  /** 获取或创建与 turnId 关联的助手条目 */
  const ensureAssistantEntry = (turnId: string | undefined, createdAt: string): ChatEntry => {
    if (turnId && turnEntryMap.has(turnId)) {
      return turnEntryMap.get(turnId)!;
    }
    const last = entries[entries.length - 1];
    if (!turnId && last && last.role === "assistant" && !last.finishReason) {
      return last;
    }
    const entry: ChatEntry = {
      id: turnId ? `turn-${turnId}` : `asst-${createdAt}-${entries.length}`,
      role: "assistant",
      turnId,
      content: "",
      toolCalls: [],
      approvals: [],
      createdAt
    };
    entries.push(entry);
    if (turnId) turnEntryMap.set(turnId, entry);
    return entry;
  };

  for (const ev of sorted) {
    const p = ev.payload ?? {};
    const turnId = typeof p.turnId === "string" ? p.turnId : undefined;

    if (ev.role === "user" || ev.type === "user_message") {
      const content =
        typeof p.content === "string"
          ? p.content
          : typeof p.text === "string"
            ? p.text
            : "";
      const attachedFiles = Array.isArray(p.attachedFiles)
        ? p.attachedFiles.filter((x): x is string => typeof x === "string")
        : undefined;
      entries.push({
        id: ev.id,
        role: "user",
        turnId,
        content,
        attachedFiles,
        toolCalls: [],
        approvals: [],
        createdAt: ev.createdAt
      });
      continue;
    }

    if (ev.type === "turn_started") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      if (typeof p.modelId === "string") entry.modelId = p.modelId;
      if (typeof p.scene === "string") entry.scene = p.scene as SceneType;
      entry.isStreaming = true;
      continue;
    }

    if (ev.type === "text_delta" || ev.type === "assistant_message" || ev.type === "message") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      const chunk =
        typeof p.delta === "string"
          ? p.delta
          : typeof p.content === "string"
            ? p.content
            : typeof p.text === "string"
              ? p.text
              : "";
      entry.content += chunk;
      continue;
    }

    if (ev.type === "reasoning_delta" || ev.type === "reasoning") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      const chunk =
        typeof p.delta === "string"
          ? p.delta
          : typeof p.text === "string"
            ? p.text
            : "";
      entry.reasoning = (entry.reasoning ?? "") + chunk;
      continue;
    }

    if (ev.type === "tool_call") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      const callId = typeof p.callId === "string" ? p.callId : ev.id;
      if (!entry.toolCalls.some((t) => t.callId === callId)) {
        entry.toolCalls.push({
          callId,
          toolName: typeof p.toolName === "string" ? p.toolName : "tool",
          args: (typeof p.args === "object" && p.args !== null ? p.args : {}) as Record<string, unknown>,
          riskLevel: (p.riskLevel === "L2" || p.riskLevel === "L3" ? p.riskLevel : "L1"),
          status: "running"
        });
      }
      continue;
    }

    if (ev.type === "tool_result") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      const callId = typeof p.callId === "string" ? p.callId : "";
      const target = entry.toolCalls.find((t) => t.callId === callId);
      const ok = Boolean(p.ok);
      if (target) {
        target.status = ok ? "done" : "error";
        target.ok = ok;
        target.summary = typeof p.summary === "string" ? p.summary : "";
        target.output = p.output;
        target.durationMs = typeof p.durationMs === "number" ? p.durationMs : undefined;
      } else {
        entry.toolCalls.push({
          callId: callId || ev.id,
          toolName: typeof p.toolName === "string" ? p.toolName : "tool",
          args: {},
          riskLevel: "L1",
          status: ok ? "done" : "error",
          ok,
          summary: typeof p.summary === "string" ? p.summary : "",
          output: p.output,
          durationMs: typeof p.durationMs === "number" ? p.durationMs : undefined
        });
      }
      continue;
    }

    if (ev.type === "approval_required") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      const approvalId = typeof p.approvalId === "string" ? p.approvalId : ev.id;
      if (!entry.approvals.some((a) => a.approvalId === approvalId)) {
        entry.approvals.push({
          approvalId,
          callId: typeof p.callId === "string" ? p.callId : "",
          toolName: typeof p.toolName === "string" ? p.toolName : "tool",
          riskLevel: p.riskLevel === "L2" ? "L2" : "L3",
          title: typeof p.title === "string" ? p.title : "操作风险确认",
          detail: typeof p.detail === "string" ? p.detail : "",
          commandOrPath: typeof p.commandOrPath === "string" ? p.commandOrPath : "",
          status: "pending"
        });
      }
      continue;
    }

    if (ev.type === "approval_resolved") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      const approvalId = typeof p.approvalId === "string" ? p.approvalId : "";
      const card = entry.approvals.find((a) => a.approvalId === approvalId);
      if (card && (p.decision === "allow_once" || p.decision === "allow_session" || p.decision === "reject")) {
        card.status = p.decision;
      }
      continue;
    }

    if (ev.type === "turn_error") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      entry.errorMessage = typeof p.message === "string" ? p.message : "执行过程中出现异常";
      entry.isStreaming = false;
      continue;
    }

    if (ev.type === "turn_completed") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      entry.finishReason = p.finishReason === "aborted" ? "aborted" : "stop";
      entry.isStreaming = false;
      continue;
    }

    if (ev.type === "session_compacted") {
      const summaryText =
        typeof p.summaryText === "string"
          ? p.summaryText
          : typeof p.content === "string"
            ? p.content
            : "";
      const compactedBeforeSeq =
        typeof p.compactedBeforeSeq === "number" ? p.compactedBeforeSeq : undefined;
      const compactedCount =
        typeof p.compactedCount === "number" ? p.compactedCount : undefined;
      const statsObj = p.stats as Partial<SessionStats> | undefined;
      const contextTokensAfter =
        statsObj && typeof statsObj.lastContextTokens === "number"
          ? statsObj.lastContextTokens
          : undefined;
      entries.push({
        id: ev.id,
        role: "system",
        type: "session_compacted",
        content: summaryText,
        compactedBeforeSeq,
        compactedCount,
        contextTokensAfter,
        toolCalls: [],
        approvals: [],
        createdAt: ev.createdAt
      });
      continue;
    }

    // 兜底处理纯 assistant/system 文本事件
    if (ev.role === "assistant") {
      const entry = ensureAssistantEntry(turnId, ev.createdAt);
      const text = typeof p.content === "string" ? p.content : typeof p.text === "string" ? p.text : "";
      if (text) entry.content += text;
    }
  }

  return entries;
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
  createSession: (workspaceId?: string, scene?: SceneType) => Promise<Session | null>;
  deleteSession: (sessionId: string) => Promise<void>;
  switchScene: (scene: SceneType) => Promise<void>;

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

  // 右侧快照与撤销
  snapshots: FileSnapshot[];
  refreshSnapshots: () => Promise<void>;
  revertSingleSnapshot: (snapshotId: string, force?: boolean) => Promise<{ conflict?: boolean; message?: string }>;
  revertTurnSnapshots: (turnId: string, force?: boolean) => Promise<{ conflict?: boolean; message?: string }>;

  // 模型、Magpie 路由、MCP、插件/Skill、两级记忆
  models: ModelProvider[];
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
  upsertSkill: (input: UpsertSkillInput) => Promise<boolean>;
  scanSkills: (workspaceId?: string) => Promise<ScanSkillsResult | null>;
  toggleSkill: (id: string, enabled: boolean) => Promise<void>;
  updateSkillScene: (id: string, scene: SceneType) => Promise<void>;
  memories: MemoryItem[];
  createMemory: (input: CreateMemoryInput) => Promise<boolean>;
  deleteMemory: (id: string) => Promise<void>;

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
  const [models, setModels] = useState<ModelProvider[]>([]);
  const [selectedModelKey, setSelectedModelKey] = useState<string>("");
  const [magpieStatus, setMagpieStatus] = useState<MagpieStatusData | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [plugins, setPlugins] = useState<ExtensionPlugin[]>([]);
  const [skills, setSkills] = useState<ExtensionSkill[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const searchMountedRef = useRef(false);
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const skillsRef = useRef<ExtensionSkill[]>(skills);
  skillsRef.current = skills;
  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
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
    void detectInitialOsStyle().then(setOsStyle);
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

  /** 拉取模型、扩展、MCP、Magpie 与记忆等全局配置 */
  const loadGlobalConfigs = useCallback(async (workspaceId?: string | null) => {
    const [modelList, extData, memoryList, mcpList, magpieData] = await Promise.all([
      apiClient.listModels().catch(() => [] as ModelProvider[]),
      apiClient.listExtensions().catch(() => ({ plugins: [], skills: [] })),
      apiClient.listMemories(workspaceId ?? undefined).catch(() => [] as MemoryItem[]),
      apiClient.listMcpServers().catch(() => [] as McpServer[]),
      apiClient.getMagpieStatus().catch(() => null)
    ]);

    setModels(modelList);
    setPlugins(extData.plugins);
    setSkills(extData.skills);
    setMemories(memoryList);
    setMcpServers(mcpList);
    if (magpieData) {
      setMagpieStatus(magpieData);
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

  /** 加载指定会话的历史事件与代码快照 */
  const loadSessionDetail = useCallback(async (sessionId: string) => {
    setLoadingSessionData(true);
    try {
      const [events, snaps] = await Promise.all([
        apiClient.listSessionEvents(sessionId),
        apiClient.listSnapshots(sessionId)
      ]);
      if (activeSessionIdRef.current !== sessionId) return;
      const entries = projectEventsToChatEntries(events);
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
      setChatEntries(entries);
      setSnapshots(snaps);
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
          setRightTab(SCENE_META[firstSession.scene].defaultRightTab);
          await loadSessionDetail(firstSession.id);
        } else {
          setActiveSessionId(null);
          const ws = wsList.find((w) => w.id === targetWorkspaceId);
          const defaultScene: SceneType = ws?.kind === "personal" ? "office" : "coding";
          setActiveScene(defaultScene);
          setRightTab(SCENE_META[defaultScene].defaultRightTab);
          setChatEntries([]);
          setSnapshots([]);
        }

        await loadGlobalConfigs(targetWorkspaceId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "无法连接到本地 Runtime";
        setRuntimeStatus("offline");
        setRuntimeError(msg);
      }
    },
    [loadGlobalConfigs, loadSessionDetail, mergeSessionsStats]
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
        setChatEntries((prev) => {
          if (prev.some((e) => e.turnId === p.turnId && e.role === "assistant")) {
            return prev.map((e) =>
              e.turnId === p.turnId && e.role === "assistant"
                ? { ...e, isStreaming: true, modelId: p.modelId, scene: p.scene }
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
              scene: p.scene,
              toolCalls: [],
              approvals: [],
              isStreaming: true
            }
          ];
        });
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
                toolCalls: [],
                approvals: [],
                createdAt: new Date().toISOString()
              }
            ];
          });
        }
      },
      onTurnCompleted: (p) => {
        setStreamingTurnId((cur) => (cur === p.turnId ? null : cur));
        setChatEntries((prev) =>
          prev.map((e) =>
            e.turnId === p.turnId && e.role === "assistant"
              ? { ...e, isStreaming: false, finishReason: p.finishReason }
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
      }
    });

    return () => {
      unsubscribe();
    };
  }, [activeSessionId, runtimeStatus, loadSessionDetail, pushToast, bumpLocalStreamRate, mergeSessionsStats]);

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

  /** 当前选中模型的上下文窗口上限 */
  const currentModelContextWindow = useMemo(() => {
    const parsed = parseModelKey(selectedModelKey);
    if (!parsed) return 128000;
    const magpieInfo = magpieStatus?.models.find((m) => m.id === parsed.modelId);
    return resolveModelContextWindow(parsed.modelId, magpieInfo?.contextWindow);
  }, [selectedModelKey, magpieStatus]);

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
      setRightTab(SCENE_META[target.scene].defaultRightTab);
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
        setRightTab(SCENE_META[nextScene].defaultRightTab);
        setChatEntries([]);
        setSnapshots([]);
      }
    },
    [workspaces, sessions, selectSession]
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
        setRightTab(SCENE_META[nextScene].defaultRightTab);
        setChatEntries([]);
        setSnapshots([]);
        pushToast(`已创建${created.kind === "coding" ? "项目" : "个人"}空间「${created.name}」`);
        return created;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "创建工作空间失败";
        pushToast(msg, "error");
        return null;
      }
    },
    [pushToast]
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
              void loadSessionDetail(rest[0].id);
            } else {
              setChatEntries([]);
              setSnapshots([]);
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
    [activeWorkspaceId, activeSessionId, loadSessionDetail, pushToast]
  );

  /** 创建新会话 */
  const createSession = useCallback(
    async (workspaceId?: string, scene?: SceneType): Promise<Session | null> => {
      const targetWsId = workspaceId ?? activeWorkspaceId ?? workspaces[0]?.id;
      if (!targetWsId) {
        pushToast("请先创建一个工作空间", "error");
        return null;
      }
      const ws = workspaces.find((w) => w.id === targetWsId);
      const targetScene = scene ?? (ws?.kind === "personal" ? "office" : activeScene);
      try {
        const created = await apiClient.createSession({
          workspaceId: targetWsId,
          scene: targetScene
        });
        setSessions((prev) => [created, ...prev]);
        setActiveWorkspaceId(created.workspaceId);
        setActiveSessionId(created.id);
        setActiveScene(created.scene);
        setRightTab(SCENE_META[created.scene].defaultRightTab);
        setCollapsedSpaces((prev) => ({ ...prev, [created.workspaceId]: false }));
        setChatEntries([]);
        setSnapshots([]);
        setStreamingTurnId(null);
        setCacheDirty(false);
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
    [activeWorkspaceId, workspaces, activeScene, currentModelContextWindow, pushToast]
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
              void loadSessionDetail(next.id);
            } else {
              setChatEntries([]);
              setSnapshots([]);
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
    [activeSessionId, loadSessionDetail, pushToast]
  );

  /** 切换工作场景并持久化到当前会话 */
  const switchScene = useCallback(
    async (scene: SceneType) => {
      setActiveScene(scene);
      setRightTab(SCENE_META[scene].defaultRightTab);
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

      let targetSessionId = activeSessionId;
      if (!targetSessionId) {
        const created = await createSession(activeWorkspaceId ?? undefined, activeScene);
        if (!created) return false;
        targetSessionId = created.id;
      }

      const modelParsed = parseModelKey(selectedModelKey);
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
          providerId: modelParsed?.providerId,
          modelId: modelParsed?.modelId,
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
              modelId: modelParsed?.modelId,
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
      activeSessionId,
      activeWorkspaceId,
      activeScene,
      attachedFiles,
      createSession,
      pushToast,
      selectedModelKey,
      selectedSkillId,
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

  /** 整轮快照一键撤销，处理 40901 外部修改冲突 */
  const revertTurnSnapshots = useCallback(
    async (turnId: string, force = false): Promise<{ conflict?: boolean; message?: string }> => {
      if (!activeSessionId) return {};
      try {
        await apiClient.revertTurn(activeSessionId, turnId, force);
        await refreshSnapshots();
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
    [activeSessionId, pushToast, refreshSnapshots]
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

  /** 实时拉取可用模型 ID 列表 */
  const discoverModels = useCallback(
    async (input: DiscoverModelsInput): Promise<DiscoverModelsResult | null> => {
      try {
        const res = await apiClient.discoverModels(input);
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

  /** 插件启停 */
  const togglePlugin = useCallback(
    async (id: string, enabled: boolean) => {
      try {
        const updated = await apiClient.togglePlugin(id, enabled);
        setPlugins((prev) => prev.map((p) => (p.id === id ? updated : p)));
        if (chatEntries.length > 0) setCacheDirty(true);
        pushToast(`${enabled ? "已启用" : "已停用"}插件：${updated.name}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "切换插件状态失败";
        pushToast(msg, "error");
      }
    },
    [chatEntries.length, pushToast]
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
        pushToast(`已更新 Skill「${updated.name}」场景为 ${SCENE_META[scene].label}`);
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
    refreshSnapshots,
    revertSingleSnapshot,
    revertTurnSnapshots,

    models,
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
    upsertSkill,
    scanSkills,
    toggleSkill,
    updateSkillScene,
    memories,
    createMemory,
    deleteMemory,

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
