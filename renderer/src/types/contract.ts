/**
 * CreaOne 前后端通信与 Electron Preload 契约类型定义
 * 严格对应 .orchestrator/.../01-spec.md 第四章唯一事实源
 */

/** 工作场景 ID（包含内置 4 场景及用户自定义场景） */
export type SceneType = string;

/** 思考等级：auto 跟随模型默认；low/medium/high 映射推理强度 */
export type ReasoningLevel = "auto" | "low" | "medium" | "high";
/** 右侧上下文面板 Tab */
export type RightTabType = "diff" | "table" | "review" | "browser" | "orchestration";

/** 设置中心 Tab */
export type SettingsTabType =
  | "plugins"
  | "models"
  | "mcp"
  | "memory"
  | "scenes"
  | "project-actions"
  | "harnesses"
  | "orchestration"
  | "about";

/** 工作场景配置对象（含内置与自定义场景） */
export interface SceneConfig {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  toolsBadge: string;
  instruction: string;
  defaultRightTab: RightTabType;
  isBuiltin: boolean;
  updatedAt: string;
}

/** 新增自定义场景请求体 */
export interface CreateSceneInput {
  id?: string;
  label: string;
  shortLabel?: string;
  description?: string;
  toolsBadge?: string;
  instruction: string;
  defaultRightTab?: RightTabType;
}

/** 更新场景请求体 */
export interface UpdateSceneInput {
  label?: string;
  shortLabel?: string;
  description?: string;
  toolsBadge?: string;
  instruction?: string;
  defaultRightTab?: RightTabType;
}

/** 会话级权限模式 */
export type PermissionMode = "standard" | "workspace" | "full";

/** 设置中心允许作为新会话默认值的权限模式（严禁默认 full） */
export type DefaultPermissionMode = "standard" | "workspace";

/** Agent 运行时行为配置 */
export interface AgentRuntimeConfig {
  maxModelSteps: number;
  defaultPermissionMode: DefaultPermissionMode;
}

/** 默认 Agent 运行时配置 */
export const DEFAULT_AGENT_CONFIG: AgentRuntimeConfig = {
  maxModelSteps: 40,
  defaultPermissionMode: "standard"
};

/** 工作空间类型 */
export type WorkspaceKind = "coding" | "personal";

/** 会话列表分组视图模式 */
export type SessionGroupMode = "space" | "time";

/** 工具风险等级 */
export type RiskLevel = "L1" | "L2" | "L3";

/** 审批决议类型 */
export type ApprovalDecision = "allow_once" | "allow_session" | "reject";

/** 模型供应商接口类型 */
export type ApiType = "openai" | "anthropic" | "openai-compatible";

/** 统一接口响应包装 */
export interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
}

/** 运行时连接配置 */
export interface RuntimeConfig {
  baseUrl: string;
  token: string;
}

/** 健康检查响应（接口 1） */
export interface HealthData {
  status: string;
  version: string;
  uptimeSec: number;
}

/** 工作空间对象（接口 2） */
export interface Workspace {
  id: string;
  name: string;
  kind: WorkspaceKind;
  rootPath: string | null;
  lastOpenedAt: string;
}

/** 创建工作空间请求体 */
export interface CreateWorkspaceInput {
  name: string;
  kind: WorkspaceKind;
  rootPath?: string;
}

/** 会话遥测统计指标（契约扩展 F） */
export interface SessionStats {
  /** 已完成对话轮次 */
  rounds: number;
  /** 累计工具/推理步数 */
  steps: number;
  /** 累计输入 Token */
  inputTokens: number;
  /** 累计输出 Token */
  outputTokens: number;
  /** 累计命中缓存 Token */
  cachedInputTokens: number;
  /** 累计总 Token（inputTokens + outputTokens） */
  totalTokens: number;
  /** 当前上下文窗口实际占用估算 Token */
  lastContextTokens: number;
  /** 当前模型上下文上限（0 表示未知） */
  contextWindow: number;
  /** 当前上下文窗口来源（可选，便于遥测与排查） */
  contextWindowSource?: ContextWindowSource;
  /** 最近输出速率（tok/s，保留 1 位小数或整数） */
  tokensPerSec: number;
  /** 缓存命中百分比（0-100） */
  cacheHitRate: number;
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

/** 会话对象（接口 3，含扩展遥测统计与压缩摘要） */
export interface Session {
  id: string;
  workspaceId: string;
  workspaceName: string;
  workspaceKind: WorkspaceKind;
  scene: SceneType;
  permissionMode: PermissionMode;
  title: string;
  updatedAt: string;
  stats?: SessionStats;
  summaryText?: string | null;
  compactedBeforeSeq?: number;
  activeHarness?: HarnessId;
  activeModel?: string;
}

/** 压缩当前会话历史请求体（接口组 15） */
export interface CompactSessionInput {
  providerId?: string;
  modelId?: string;
}

/** 压缩当前会话历史响应（接口组 15） */
export interface CompactSessionResult {
  sessionId: string;
  summaryText: string;
  compactedBeforeSeq: number;
  compactedCount: number;
  stats: SessionStats;
}

/** 新建会话请求体 */
export interface CreateSessionInput {
  workspaceId: string;
  scene?: SceneType;
  permissionMode?: PermissionMode;
  title?: string;
}

/** 更新会话请求体 */
export interface UpdateSessionInput {
  scene?: SceneType;
  permissionMode?: PermissionMode;
  title?: string;
}

/** 持久化历史事件（接口 4） */
export interface SessionEventRecord {
  id: string;
  sessionId: string;
  seq: number;
  role: "user" | "assistant" | "tool" | "system";
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

/** 附件类型（预留扩展位） */
export type AttachmentKind = "image" | "file";

/** 落事件、走网线的稳定元数据（不含字节、不含本地路径以外的隐私字段） */
export interface AttachmentMeta {
  id: string;
  kind: AttachmentKind;
  name: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  path?: string;
}

/** 渲染进程草稿态附件（不落库、不上网） */
export interface DraftAttachment extends AttachmentMeta {
  previewUrl?: string;
  status: "ready" | "uploading" | "failed";
  error?: string;
}

/** 消息入参里的附件引用 */
export type AttachmentInput =
  | { kind: "image"; id: string }
  | { kind: "file"; id: string }
  | { kind: "file"; path: string };

/** 上传附件请求体（POST /api/v1/sessions/:sessionId/attachments） */
export interface UploadAttachmentInput {
  fileName: string;
  mime: string;
  size: number;
  base64Data: string;
}

/** 前端消息气泡附件展示项（乐观发送期间可暂带本地 previewUrl） */
export interface ChatAttachment extends AttachmentMeta {
  previewUrl?: string;
}

/** SSE：用户消息落盘事件载荷 */
export interface SseUserMessagePayload {
  sessionId?: string;
  turnId: string;
  content: string;
  attachedFiles?: string[];
  attachments?: AttachmentMeta[];
}

/** 发送用户消息请求体（接口 5） */
export interface SendMessageInput {
  content: string;
  scene?: SceneType;
  permissionMode?: PermissionMode;
  providerId?: string;
  modelId?: string;
  harnessId?: HarnessId;
  skillIds?: string[];
  /** 思考等级：auto 跟随模型默认；low/medium/high 映射推理强度 */
  reasoning?: ReasoningLevel;
  attachments?: AttachmentInput[];
  /** @deprecated 兼容旧客户端，请优先使用 attachments */
  attachedFiles?: string[];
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

/** 审批处理请求体（接口 8） */
export interface ResolveApprovalInput {
  decision: ApprovalDecision;
  reason?: string;
}

/** 审批处理响应（接口 8） */
export interface ResolveApprovalResult {
  approvalId: string;
  decision: string;
}

/** 会话级活跃待审批记录（GET /api/v1/sessions/:id/approvals） */
export interface PendingApprovalRecord {
  approvalId: string;
  sessionId: string;
  turnId: string;
  callId: string;
  toolName: string;
  riskLevel: "L2" | "L3";
  commandOrPath: string;
  title: string;
  detail: string;
  guardrailReason?: string;
  allowSession?: boolean;
  sessionGrantLabel?: string;
}

/** 文件变更快照（接口 9） */
export interface FileSnapshot {
  id: string;
  turnId: string;
  filePath: string;
  isNew: boolean;
  beforeHash: string;
  afterHash: string;
  additions: number;
  deletions: number;
  diffText: string;
  reverted: boolean;
  createdAt: string;
}

/** 撤销快照响应（接口 9 / 接口 8 兼容回滚） */
export interface RevertSnapshotResult {
  reverted: boolean;
  snapshotId?: string;
  turnId?: string;
  revertedIds?: string[];
  checkpointId?: string;
  revertedFiles?: string[];
}

/** 模型供应商配置（接口 10，绝不含明文 API Key） */
export interface ModelProvider {
  id: string;
  name: string;
  apiType: ApiType;
  baseUrl: string;
  hasApiKey: boolean;
  maskedKey: string;
  models: string[];
  isDefault: boolean;
  isUtility: boolean;
}

/** 新增或更新模型供应商请求体 */
export interface UpsertModelProviderInput {
  id?: string;
  name: string;
  apiType: ApiType;
  baseUrl: string;
  apiKey?: string;
  models: string[];
  isDefault?: boolean;
  isUtility?: boolean;
}

/** 模型连通性测试响应 */
export interface TestModelResult {
  ok: boolean;
  latencyMs: number;
  replyPreview: string;
}

/** 实时拉取可用模型列表请求体（扩展接口 10） */
export interface DiscoverModelsInput {
  providerId?: string;
  apiType: ApiType;
  baseUrl: string;
  apiKey?: string;
}

/** 发现的模型条目 */
export interface DiscoveredModelItem {
  id: string;
  displayName: string;
  ownedBy?: string;
  isRoutingGroup?: boolean;
  contextWindow?: number;
}

/** 实时拉取可用模型列表响应 */
export interface DiscoverModelsResult {
  models: DiscoveredModelItem[];
}

/** 上下文窗口解析来源（优先级：user > discovered > provider > builtin > fallback） */
export type ContextWindowSource = "user" | "discovered" | "provider" | "builtin" | "fallback";

/** 上下文窗口解析结果（含可读来源与内置/发现冲突信息） */
export interface ContextWindowResolution {
  tokens: number;
  source: ContextWindowSource;
  /** 中文可读来源，直接用于 tooltip，如「接口发现（/v1/models）」或「内置规则」 */
  detail: string;
  /** 仅当内置规则与发现值不一致时出现 */
  conflict?: {
    tokens: number;
    source: Exclude<ContextWindowSource, "user" | "builtin">;
  };
}

/** 单个模型上下文窗口解析条目（GET / PUT /api/v1/models/context-windows） */
export interface ModelContextWindowItem extends ContextWindowResolution {
  providerId: string;
  modelId: string;
}

/** 获取模型上下文窗口列表响应 */
export interface ListModelContextWindowsResult {
  items: ModelContextWindowItem[];
}

/** 设置或清除模型上下文窗口覆盖请求体（tokens = 0 表示清除覆盖恢复自动） */
export interface SetModelContextWindowInput {
  providerId: string;
  modelId: string;
  tokens: number;
}

/** Magpie 路由模型条目（接口组 14） */
export interface MagpieModelItem {
  id: string;
  displayName: string;
  label: string;
  ownedBy: string;
  isRoutingGroup: boolean;
  contextWindow?: number;
}

/** Magpie 本地网关探测响应（接口组 14） */
export interface MagpieStatusData {
  online: boolean;
  baseUrl: string;
  dashboardUrl: string;
  error: string | null;
  models: MagpieModelItem[];
}

/** 一键同步 Magpie 模型请求体（接口组 14） */
export interface SyncMagpieInput {
  models: string[];
  isDefault?: boolean;
  isUtility?: boolean;
  baseUrl?: string;
}

/** 插件状态枚举（兼容后端 ready/disabled/error 与通用 ok） */
export type PluginStatus = "ready" | "disabled" | "ok" | "error" | string;

/** 插件信息（接口 11） */
export interface ExtensionPlugin {
  id: string;
  name: string;
  version: string;
  source: "builtin" | "team" | "local" | string;
  description: string;
  enabled: boolean;
  status: PluginStatus;
  lastError: string | null;
}

/** 判定插件是否处于异常隔离状态 */
export function isPluginError(plugin: Pick<ExtensionPlugin, "status" | "lastError">): boolean {
  return plugin.status === "error" || Boolean(plugin.lastError);
}

/** Skill 信息（接口 11，含本机扫描与启停扩展字段） */
export interface ExtensionSkill {
  id: string;
  pluginId: string | null;
  source: "builtin" | "team" | "local" | "discovered" | "project" | string;
  scene: SceneType;
  name: string;
  description?: string | null;
  installPath?: string | null;
  contentMd: string;
  enabled: boolean;
}

/** 扩展清单响应（接口 11） */
export interface ExtensionsData {
  plugins: ExtensionPlugin[];
  skills: ExtensionSkill[];
}

/** 新建或保存自定义 Skill 请求体 */
export interface UpsertSkillInput {
  id?: string;
  name: string;
  scene: SceneType;
  contentMd: string;
}

/** 扫描本机已安装 Skills 请求体 */
export interface ScanSkillsInput {
  workspaceId?: string;
}

/** 扫描本机已安装 Skills 响应 */
export interface ScanSkillsResult {
  added: number;
  updated: number;
  skills: ExtensionSkill[];
}

/** 切换 Skill 启用状态或场景请求体 */
export interface UpdateSkillStateInput {
  enabled?: boolean;
  scene?: SceneType;
}

/* ============================================================================
   插件热安装、卸载与团队配置包契约（契约扩展 J）
   ============================================================================ */

/** 本地 .zip 插件安装请求体 */
export interface InstallPluginZipInput {
  fileName: string;
  base64Data: string;
}

/** 本地 .zip 插件安装响应 */
export interface InstallPluginZipResult {
  plugin: ExtensionPlugin;
  skillsAdded: number;
}

/** 团队配置包订阅状态响应 */
export interface TeamBundleConfig {
  subscriptionUrl: string;
  lastSyncedAt: string | null;
  teamName: string | null;
}

/** 团队配置包导入或 URL 同步请求体 */
export interface SyncTeamBundleInput {
  url?: string;
  bundleJson?: string;
}

/** 团队配置包同步结果 */
export interface TeamBundleSyncResult {
  teamName: string;
  modelsMerged: number;
  pluginsMerged: number;
  skillsMerged: number;
  mcpsMerged: number;
  syncedAt: string;
}

/* ============================================================================
   结构化办公表格/评审预览与导出契约（契约扩展 I）
   ============================================================================ */

/** 表格单元格标量类型 */
export type TableCellValue = string | number | boolean | null;

/** 表格内联 SVG 图表配置 */
export interface TablePreviewChart {
  type: "bar" | "line";
  labelKey: string;
  valueKey: string;
  unit?: string;
}

/** 表格与图表预览载荷 */
export interface TablePreviewPayload {
  kind: "table";
  title: string;
  columns: string[];
  rows: Array<Record<string, TableCellValue>>;
  chart?: TablePreviewChart;
}

/** 需求评审条目风险/类别等级 */
export type ReviewItemLevel = "高危" | "中危" | "边界" | "测试";

/** 需求评审清单单条条目 */
export interface ReviewChecklistItem {
  id: string;
  level: ReviewItemLevel;
  text: string;
  done: boolean;
}

/** 需求评审清单预览载荷 */
export interface ReviewChecklistPayload {
  kind: "review";
  title: string;
  summary: string;
  items: ReviewChecklistItem[];
}

/** 导出当前表格为 Excel 请求体 */
export interface ExportExcelInput {
  title: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
  fileName?: string;
}

/** 导出当前评审/报告为 Word 请求体 */
export interface ExportWordInput {
  title: string;
  summary: string;
  items: Array<{ level: string; text: string; done: boolean }>;
  fileName?: string;
}

/** 办公文档导出响应 */
export interface ExportArtifactResult {
  filePath: string;
  bytes: number;
}

/** 两级记忆条目（接口 12） */
export interface MemoryItem {
  id: string;
  scope: "user" | "project";
  workspaceId: string | null;
  title: string;
  content: string;
  updatedAt: string;
}

/** 新增记忆请求体 */
export interface CreateMemoryInput {
  scope: "user" | "project";
  workspaceId?: string;
  title: string;
  content: string;
}

/* ============================================================================
   标准 MCP 客户端管理契约（接口组 13）
   ============================================================================ */

/** MCP 传输协议类型 */
export type McpTransport = "stdio" | "streamable-http" | "sse";

/** MCP 服务连接状态 */
export type McpStatus = "idle" | "connected" | "error";

/** MCP 远端工具信息 */
export interface McpToolInfo {
  name: string;
  description: string;
}

/** MCP 服务配置与状态对象 */
export interface McpServer {
  id: string;
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  riskLevel: RiskLevel;
  enabled: boolean;
  status: McpStatus;
  lastError: string | null;
  tools: McpToolInfo[];
  updatedAt: string;
}

/** 新增或更新 MCP 服务请求体 */
export interface UpsertMcpServerInput {
  id?: string;
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  riskLevel?: RiskLevel;
  enabled?: boolean;
}

/** 测试 MCP 连接并刷新工具列表响应 */
export interface TestMcpServerResult {
  ok: boolean;
  tools: McpToolInfo[];
  error: string | null;
}

/* ============================================================================
   SSE 实时事件载荷类型（接口 7 规定的 14 种事件）
   ============================================================================ */

export interface SseTurnStartedPayload {
  sessionId: string;
  turnId: string;
  scene: SceneType;
  modelId: string;
  harnessId?: HarnessId;
}

export interface SseTextDeltaPayload {
  sessionId: string;
  turnId: string;
  delta: string;
}

export interface SseReasoningDeltaPayload {
  sessionId: string;
  turnId: string;
  delta: string;
}

export interface SseToolCallPayload {
  sessionId: string;
  turnId: string;
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
}

export interface SseToolResultPayload {
  sessionId: string;
  turnId: string;
  callId: string;
  toolName: string;
  ok: boolean;
  summary: string;
  output: unknown;
  durationMs: number;
}

export interface SseApprovalRequiredPayload {
  sessionId: string;
  turnId: string;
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
}

export interface SseApprovalResolvedPayload {
  sessionId: string;
  turnId: string;
  approvalId: string;
  decision: ApprovalDecision;
}

export interface SseSnapshotCreatedPayload {
  sessionId: string;
  turnId: string;
  snapshot: {
    id: string;
    filePath: string;
    isNew: boolean;
    additions: number;
    deletions: number;
    diffText: string;
  };
}

export interface SseSessionTitleUpdatedPayload {
  sessionId: string;
  title: string;
}

export interface SseTurnCompletedPayload {
  sessionId: string;
  turnId: string;
  finishReason: "stop" | "aborted";
  stats?: SessionStats;
  /** true 表示达到单轮最大工具调用步数上限并输出了阶段总结 */
  stepLimitReached?: boolean;
}

export interface SseTurnErrorPayload {
  sessionId: string;
  turnId: string;
  code: number;
  message: string;
}

export interface SseHeartbeatPayload {
  ts: number;
  replayGap?: boolean;
}

export interface SseTurnMetricsPayload {
  sessionId: string;
  turnId: string;
  stats: SessionStats;
}

export interface SseSessionCompactedPayload {
  sessionId: string;
  summaryText: string;
  compactedBeforeSeq: number;
  stats: SessionStats;
  /** true 表示由 75% 上下文阈值自动触发换窗摘要 */
  auto?: boolean;
}

/** SSE 结构化预览事件载荷（表格与图表 / 评审清单） */
export type SseArtifactPreviewPayload =
  | {
      sessionId: string;
      turnId: string;
      kind: "table";
      payload: TablePreviewPayload;
    }
  | {
      sessionId: string;
      turnId: string;
      kind: "review";
      payload: ReviewChecklistPayload;
    };

/** SSE Subagent 启动事件载荷（契约扩展 K） */
export interface SseSubagentStartedPayload {
  sessionId: string;
  turnId: string;
  subagentId: string;
  role: string;
  task: string;
}

/** SSE Subagent 完成事件载荷（契约扩展 K） */
export interface SseSubagentCompletedPayload {
  sessionId: string;
  turnId: string;
  subagentId: string;
  role: string;
  ok: boolean;
  summary: string;
  durationMs: number;
}

/** Subagent SSE 事件联合类型 */
export type SubagentEventPayload = SseSubagentStartedPayload | SseSubagentCompletedPayload;

/* ============================================================================
   M1 多 Harness 控制面与 Git Checkpoint 契约
   ============================================================================ */

/** Master 执行引擎 ID（支持内建及外部 CLI 扩展） */
export type HarnessId =
  | "creaone-native"
  | "claude-code"
  | "codex"
  | "deepseek-harness"
  | "opencode"
  | "antigravity"
  | (string & {});

/** 引擎切换上下文交接模式 */
export type HandoffMode = "resume" | "full_handoff" | "delta_handoff" | "none";

/** 引擎能力声明矩阵 */
export interface HarnessCapabilities {
  canBeMaster: boolean;
  canInjectMcp: boolean;
  supportsResume: boolean;
  supportsApprovals: boolean;
  supportsStreaming: boolean;
  supportsOfficeAndBrowser: boolean;
}

/** 引擎可用模型选项 */
export interface HarnessModelOption {
  id: string;
  label: string;
  contextWindow?: number;
  isDefault?: boolean;
}

/** 引擎探测与配置信息 */
export interface HarnessInfo {
  id: HarnessId;
  name: string;
  /** 引擎分类（builtin：内置 / acp：自定义本地 ACP 协议引擎） */
  kind?: "builtin" | "acp";
  available: boolean;
  authenticated: boolean;
  version: string | null;
  executablePath: string | null;
  configuredPath: string;
  /** ACP 启动命令（仅 kind === "acp" 时返回） */
  command?: string;
  /** ACP 启动参数数组（仅 kind === "acp" 时返回） */
  args?: string[];
  /** ACP 预设模板 ID（可选） */
  presetId?: string;
  /** 已配置的环境变量键名列表（仅脱敏键名，严禁回传明文值） */
  envKeys?: string[];
  defaultModel: string;
  reason: string | null;
  models: HarnessModelOption[];
  capabilities: HarnessCapabilities;
  checkedAt: string;
}

/** 外部 Agent 引擎的版本更新提示（检测当前版本 + 联网核对最新版本，仅提示不自动安装） */
export interface HarnessUpgradeInfo {
  id: HarnessId;
  name: string;
  currentVersion: string | null;
  latestVersion: string | null;
  hasUpdate: boolean;
  packageName: string | null;
  upgradeCommand: string | null;
  status: "latest" | "update-available" | "unknown" | "manual";
  note?: string;
}

/** 一键安装外部 Agent 引擎的执行结果 */
export interface HarnessInstallResult {
  installed: boolean;
  command: string;
  output: string;
}

/** 一键安装响应（安装结果 + 安装后重新探测的引擎信息） */
export interface HarnessInstallResponse {
  result: HarnessInstallResult;
  harness: HarnessInfo;
}

/** 更新引擎配置请求体（PATCH /api/v1/harnesses/:id/config） */
export interface UpdateHarnessConfigInput {
  executablePath?: string;
  defaultModel?: string;
  /** ACP 引擎显示名称（可选，仅 ACP） */
  name?: string;
  /** ACP 引擎启动命令（可选，仅 ACP） */
  command?: string;
  /** ACP 引擎启动参数（可选，仅 ACP） */
  args?: string[];
  /** ACP 引擎环境变量增量更新（可选，仅 ACP；空字符串表示删除该环境变量） */
  env?: Record<string, string>;
}

/** 内置 ACP 预设模板定义（GET /api/v1/harnesses/acp/presets） */
export interface AcpHarnessPreset {
  id: string;
  name: string;
  description: string;
  command: string;
  args: string[];
  defaultModel: string;
}

/** 新增自定义 ACP 引擎请求体（POST /api/v1/harnesses/acp） */
export interface CreateAcpHarnessInput {
  id?: string;
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  defaultModel?: string;
  presetId?: "deepseek-harness" | "opencode" | "antigravity" | "gemini-cli" | "zcode" | "custom" | (string & {});
}

/** 删除自定义 ACP 引擎响应（DELETE /api/v1/harnesses/acp/:id） */
export interface DeleteAcpHarnessResult {
  deleted: boolean;
  id: string;
}

/** 切换会话 Master 引擎请求体（POST /api/v1/sessions/:id/harness） */
export interface SwitchSessionHarnessInput {
  harnessId: HarnessId;
  modelId?: string;
  providerId?: string;
}

/** 切换会话 Master 引擎响应 */
export interface SwitchSessionHarnessResult {
  session: Session;
  switched: boolean;
  fromHarness: HarnessId;
  toHarness: HarnessId;
}

/** 单文件 Git Checkpoint Diff 明细 */
export interface GitCheckpointFile {
  filePath: string;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  diffText: string;
  reverted: boolean;
}

/** 轮次级隐藏 Git Checkpoint 记录 */
export interface GitCheckpoint {
  id: string;
  sessionId: string;
  turnId: string;
  harnessId: HarnessId;
  beforeTree: string;
  afterTree: string;
  reverted: boolean;
  createdAt: string;
  files: GitCheckpointFile[];
}

/** 回滚 Git Checkpoint 请求体 */
export interface RevertCheckpointInput {
  filePath?: string;
  force?: boolean;
}

/** 回滚 Git Checkpoint 响应 */
export interface RevertCheckpointResult {
  reverted: boolean;
  checkpointId: string;
  filePath?: string;
  revertedFiles: string[];
}

/** SSE：会话引擎切换事件载荷 */
export interface HarnessSwitchedPayload {
  sessionId: string;
  fromHarness: HarnessId;
  toHarness: HarnessId;
  modelId?: string;
  handoffMode: HandoffMode;
}

/** SSE：Git Checkpoint 创建事件载荷 */
export interface CheckpointCreatedPayload {
  sessionId: string;
  turnId: string;
  checkpoint: GitCheckpoint;
}

/* ============================================================================
   M2 & M3：多 Agent 并发编排、任务流与 Git Worktree 隔离合并契约
   ============================================================================ */

/** 子任务执行模式 */
export type AgentTaskMode = "read_only" | "workspace_write";

/** 子任务生命周期状态 */
export type AgentTaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "merged"
  | "discarded";

/** 多 Agent 派单任务记录 */
export interface AgentTaskRecord {
  id: string;
  sessionId: string;
  parentTurnId: string;
  masterHarness: HarnessId;
  workerHarness: HarnessId;
  role: string;
  taskPrompt: string;
  mode: AgentTaskMode;
  modelId: string;
  status: AgentTaskStatus;
  worktreePath: string | null;
  worktreeBranch: string | null;
  summary: string | null;
  errorMessage: string | null;
  files: GitCheckpointFile[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  mergedAt: string | null;
}

/** 中止运行中派单任务响应 */
export interface CancelTaskResult {
  cancelled: boolean;
  task: AgentTaskRecord;
}

/** 采纳合并 Worktree 任务请求体 */
export interface MergeTaskInput {
  force?: boolean;
}

/** 采纳合并 Worktree 任务响应 */
export interface MergeTaskResult {
  merged: boolean;
  task: AgentTaskRecord;
  mergedFiles: string[];
  checkpointId?: string;
}

/** 丢弃 Worktree 任务改动响应 */
export interface DiscardTaskResult {
  discarded: boolean;
  task: AgentTaskRecord;
}

/** SSE：子任务已派发事件载荷 */
export interface TaskDispatchedPayload {
  sessionId: string;
  turnId: string;
  task: AgentTaskRecord;
}

/** SSE：子任务实时进度事件载荷 */
export interface TaskProgressPayload {
  sessionId: string;
  turnId: string;
  taskId: string;
  workerHarness: HarnessId;
  role: string;
  status: AgentTaskStatus;
  message: string;
  toolName?: string;
}

/** SSE：子任务执行结束事件载荷 */
export interface TaskCompletedPayload {
  sessionId: string;
  turnId: string;
  task: AgentTaskRecord;
}

/** SSE：独立 Worktree 变更就绪事件载荷 */
export interface WorktreeReadyPayload {
  sessionId: string;
  turnId: string;
  taskId: string;
  workerHarness: HarnessId;
  role: string;
  worktreeBranch: string;
  filesCount: number;
  additions: number;
  deletions: number;
}

/** SSE：Worktree 改动已合并到主工作区事件载荷 */
export interface TaskMergedPayload {
  sessionId: string;
  taskId: string;
  mergedFiles: string[];
  checkpointId?: string;
  task: AgentTaskRecord;
}

/** SSE：Worktree 改动已丢弃并清理事件载荷 */
export interface TaskDiscardedPayload {
  sessionId: string;
  taskId: string;
  task: AgentTaskRecord;
}

/* ============================================================================
   Wave 2：双会话工作浏览器、人工接管与轻量检查更新契约
   ============================================================================ */

/** 工作浏览器会话隔离模式 */
export type BrowserMode = "work" | "ephemeral";

/** 工作浏览器受控动作白名单类型 */
export type BrowserActionType = "click" | "type" | "press" | "select" | "scroll" | "back" | "reload";

/** 页面语义可交互元素信息 */
export interface BrowserElementInfo {
  targetId: string;
  role: string;
  name: string;
  tag: string;
  disabled?: boolean;
  valuePreview?: string;
  box?: { x: number; y: number; width: number; height: number };
}

/** 会话关联的工作浏览器实时状态 */
export interface BrowserSessionState {
  sessionId: string;
  supported: boolean;
  mode: BrowserMode;
  isOpen: boolean;
  isVisible: boolean;
  url: string;
  title: string;
  handoffRequired: boolean;
  handoffReason: string | null;
  lastObservationId: string | null;
  screenshotDataUrl: string | null;
  elements: BrowserElementInfo[];
  error: string | null;
  updatedAt: string;
}

/** 打开工作浏览器 URL 请求体 */
export interface OpenBrowserInput {
  mode?: BrowserMode;
  url: string;
}

/** 刷新工作浏览器观察截图与元素请求体 */
export interface ObserveBrowserInput {
  mode?: BrowserMode;
}

/** 执行工作浏览器受控动作请求体 */
export interface ActBrowserInput {
  observationId: string;
  action: BrowserActionType;
  targetId?: string;
  text?: string;
  key?: string;
  deltaY?: number;
}

/** 切换工作浏览器独立窗口显隐请求体 */
export interface SetBrowserVisibilityInput {
  visible: boolean;
}

/** 人工接管处置请求体 */
export interface ResolveBrowserHandoffInput {
  action: "resume" | "cancel";
}

/** 更新检查配置 */
export interface UpdateConfig {
  feedUrl: string;
  autoCheckOnStartup: boolean;
}

/** 局部更新检查配置请求体 */
export interface UpdateConfigPatch {
  feedUrl?: string;
  autoCheckOnStartup?: boolean;
}

/** 单平台发布包资产描述 */
export interface UpdateDownloadAsset {
  fileName: string;
  url: string;
  sha256?: string;
}

/** 轻量检查更新响应结果 */
export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  notes: string;
  publishedAt: string | null;
  downloadUrl: string | null;
  feedUrl: string;
  checkedAt: string;
  downloads?: Record<string, UpdateDownloadAsset>;
}

/** 立即检查更新请求体 */
export interface CheckUpdateInput {
  feedUrl?: string;
}

/** SSE 工作浏览器状态实时更新事件载荷 */
export type SseBrowserStateUpdatedPayload = BrowserSessionState & { turnId?: string };

/** SSE 人工接管请求事件载荷 */
export interface SseBrowserHandoffRequiredPayload {
  sessionId: string;
  turnId: string;
  mode: BrowserMode;
  reason: string;
  url: string;
}

/** SSE 人工接管处置完成事件载荷 */
export interface SseBrowserHandoffResolvedPayload {
  sessionId: string;
  action: "resume" | "cancel";
  url: string;
}

/* ============================================================================
   Electron Preload IPC 桥接契约
   ============================================================================ */

export interface CreaOneHostBridge {
  getRuntimeConfig(): Promise<RuntimeConfig>;
  pickDirectory(): Promise<string | null>;
  windowControl(action: "minimize" | "maximize" | "close-to-tray"): Promise<void>;
  getPlatformInfo(): Promise<{ platform: "win32" | "darwin" | "linux"; version: string }>;
  openExternal(url: string): Promise<{ opened: boolean }>;
  pathForFile(file: File): Promise<string>;
}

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
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
  status: "running" | "done" | "error";
  ok?: boolean;
  summary?: string;
  output?: unknown;
  durationMs?: number;
}

/** 单个 Subagent 只读子代理调度状态条目 */
export interface SubagentTraceItem {
  subagentId: string;
  role: string;
  task: string;
  status: "running" | "done" | "error";
  ok?: boolean;
  summary?: string;
  durationMs?: number;
}

/** 单个风险审批交互卡片状态 */
export interface ApprovalCardItem {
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
  status: "pending" | ApprovalDecision;
  submitting?: boolean;
  /** true 表示该审批因超时、重启或已结束（如 40401）被前端收敛为失效态 */
  expired?: boolean;
}

/** 前端展示用消息/轮次项 */
export interface ChatEntry {
  id: string;
  role: "user" | "assistant" | "system";
  type?: string;
  turnId?: string;
  content: string;
  attachments?: ChatAttachment[];
  attachedFiles?: string[];
  skillNames?: string[];
  reasoning?: string;
  modelId?: string;
  harnessId?: HarnessId;
  scene?: SceneType;
  harnessSwitch?: {
    fromHarness: HarnessId;
    toHarness: HarnessId;
    modelId?: string;
    handoffMode: HandoffMode;
  };
  toolCalls: ToolTraceItem[];
  subagents?: SubagentTraceItem[];
  approvals: ApprovalCardItem[];
  errorMessage?: string;
  finishReason?: "stop" | "aborted";
  /** true 表示当前轮次达到步数上限并生成阶段性总结 */
  stepLimitReached?: boolean;
  isStreaming?: boolean;
  createdAt?: string;
  compactedBeforeSeq?: number;
  compactedCount?: number;
  contextTokensAfter?: number;
  /** true 表示自动换窗摘要，false/undefined 表示手动 /compact */
  compactAuto?: boolean;
}

/** Toast 消息条 */
export interface ToastMessage {
  id: string;
  text: string;
  kind: "info" | "error";
}

/* ============================================================================
   v1.1：Windows JDK 8 + Maven 受控验证预设与交付结果契约
   ============================================================================ */

export type ProjectActionId = "compile" | "test_class";

export type ProjectActionStatus =
  | "passed"
  | "failed"
  | "no_tests"
  | "env_error"
  | "rejected"
  | "timed_out"
  | "aborted";

export interface WorkspaceProjectActionsConfig {
  workspaceId: string;
  trusted: boolean;
  jdkHome: string;
  mavenHome: string;
  modulePath: string;
  testClass: string;
  timeoutSec: number;
  updatedAt: string;
}

export interface SaveWorkspaceProjectActionsInput {
  trusted: boolean;
  jdkHome: string;
  mavenHome: string;
  modulePath?: string;
  testClass?: string;
  timeoutSec?: number;
}

export interface ProjectActionPresetSummary {
  id: ProjectActionId;
  label: string;
  description: string;
  commandPreview: string;
  enabled: boolean;
}

export interface ProjectActionEnvironmentCheck {
  ok: boolean;
  jdkVersion: string | null;
  mavenVersion: string | null;
  normalizedJdkHome: string | null;
  normalizedMavenHome: string | null;
  errors: string[];
}

export interface WorkspaceProjectActionsResponse {
  config: WorkspaceProjectActionsConfig;
  presets: ProjectActionPresetSummary[];
  detected: {
    jdkHome: string | null;
    mavenHome: string | null;
  };
}

export interface ProjectActionTestStats {
  run: number;
  failures: number;
  errors: number;
  skipped: number;
}

export interface ProjectActionResult {
  kind: "project_action_result";
  actionId: ProjectActionId;
  actionLabel: string;
  status: ProjectActionStatus;
  commandPreview: string;
  workingDir: string;
  jdkHome: string;
  jdkVersion: string | null;
  exitCode: number | null;
  durationMs: number;
  truncated: boolean;
  summary: string;
  logExcerpt: string;
  testStats?: ProjectActionTestStats;
  executedAt: string;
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
    instruction: "核对工作空间内的实现，尽量用最小改动解决用户需求。",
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
    instruction: "按证据定位问题，区分已经验证的事实与待验证的假设。",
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
    instruction: "根据用户提供的材料检查范围、异常场景和验收标准。",
    defaultRightTab: "review",
    isBuiltin: true,
    updatedAt: ""
  },
  {
    id: "office",
    label: "办公文档与数据",
    shortLabel: "办公",
    description: "Excel / CSV / Word / PDF 文档处理、图表分析与报告导出",
    toolsBadge: "按需挂载: 办公文档处理 · 表格汇总与导出",
    instruction: "整理用户提供的材料，给出清晰可复核的结果。",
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

/* ============================================================================
   内置多 Agent 闭环编排流水线契约
   ============================================================================ */

/** 编排流水线四大研发角色标识 */
export type OrchestrationRoleId = "planner" | "frontend" | "backend" | "reviewer";

/** 闭环流水线执行模式 */
export type WorkflowRunMode = "full" | "frontend_only" | "backend_only" | "review_only";

/** 闭环流水线运行状态 */
export type WorkflowRunStatus =
  | "planning"
  | "awaiting_approval"
  | "implementing"
  | "reviewing"
  | "fixing"
  | "completed"
  | "halted"
  | "failed"
  | "cancelled";

/** 闭环流水线熔断或中止原因 */
export type WorkflowHaltReason =
  | "contract_conflict"
  | "repeated_error"
  | "max_rounds_exceeded"
  | "merge_conflict"
  | "user_rejected";

/** 单个编排角色的引擎、模型与补充提示词配置 */
export interface OrchestrationRoleConfig {
  harnessId: HarnessId;
  modelId: string;
  extraPrompt: string;
  reasoning?: ReasoningLevel;
}

/** 全局多 Agent 编排配置规则 */
export interface OrchestrationProfile {
  presetId: string;
  roles: Record<OrchestrationRoleId, OrchestrationRoleConfig>;
  requirePlanApproval: boolean;
  useWorktreeForParallel: boolean;
  maxReviewRounds: number;
  haltOnContractConflict: boolean;
  haltOnRepeatedError: boolean;
  injectIntoMasterPrompt: boolean;
}

/** 局部更新全局多 Agent 编排配置请求体 */
export interface OrchestrationProfilePatch {
  presetId?: string;
  roles?: Partial<Record<OrchestrationRoleId, Partial<OrchestrationRoleConfig>>>;
  requirePlanApproval?: boolean;
  useWorktreeForParallel?: boolean;
  maxReviewRounds?: number;
  haltOnContractConflict?: boolean;
  haltOnRepeatedError?: boolean;
  injectIntoMasterPrompt?: boolean;
}

/** 内置编排预设模板定义 */
export interface OrchestrationPreset {
  id: string;
  name: string;
  description: string;
  roles: Record<OrchestrationRoleId, { harnessId: HarnessId; modelId?: string }>;
}

/** 单角色预检探针结果 */
export interface OrchestrationPreflightRole {
  role: OrchestrationRoleId;
  harnessId: HarnessId;
  modelId: string;
  available: boolean;
  authenticated: boolean;
  name: string;
  reason: string | null;
}

/** 启动前预检接口请求体 */
export interface OrchestrationPreflightInput {
  mode?: WorkflowRunMode;
  roleOverrides?: Partial<Record<OrchestrationRoleId, { harnessId?: HarnessId; modelId?: string }>>;
}

/** 启动前预检响应结果 */
export interface OrchestrationPreflightResult {
  ok: boolean;
  resolvedRoles: Record<OrchestrationRoleId, OrchestrationPreflightRole>;
  missing: Array<{
    role: OrchestrationRoleId;
    harnessId: HarnessId;
    name: string;
    reason: string;
  }>;
}

/** 启动闭环流水线请求体 */
export interface StartWorkflowInput {
  prompt: string;
  mode?: WorkflowRunMode;
  fallbackUnavailableToNative?: boolean;
  roleOverrides?: Partial<Record<OrchestrationRoleId, { harnessId?: HarnessId; modelId?: string }>>;
  /** 随编排一并提交的附件（图片/文档），会落地为可读文件并注入各角色任务提示 */
  attachments?: AttachmentInput[];
}

/** 单独重跑某阶段的覆盖设置（可就地切换引擎/模型/思考等级） */
export interface WorkflowRetryStageInput {
  harnessId?: HarnessId;
  modelId?: string;
  reasoning?: ReasoningLevel;
}

/** 规划门禁审批请求体 */
export interface ApproveWorkflowInput {
  decision: "approve" | "revise" | "reject";
  feedback?: string;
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

/** 审测问题单条目 */
export interface WorkflowReviewIssue {
  id: string;
  severity: "blocker" | "major" | "minor";
  owner: "frontend" | "backend" | "contract";
  file?: string;
  summary: string;
  suggestion?: string;
}

/** 单轮审测记录 */
export interface WorkflowReviewRound {
  round: number;
  passed: boolean;
  summary: string;
  issues: WorkflowReviewIssue[];
  rawOutput?: string;
  finishedAt: string;
}

/** 流水线各阶段子任务执行记录 */
export interface WorkflowStageRecord {
  id: string;
  phase: "planning" | "implementing" | "reviewing" | "fixing";
  role: OrchestrationRoleId;
  round: number;
  harnessId: HarnessId;
  modelId: string;
  taskId?: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  summary: string;
  startedAt?: string;
  finishedAt?: string;
  /** 可选扩展：绑定的编排图节点 ID */
  nodeId?: string;
  /** 可选扩展：该阶段流式输出文本 */
  output?: string;
  /** 可选扩展：三泳道实时轨迹列表 */
  traces?: WorkflowTraceEntry[];
  /** 可选扩展：该阶段产生的变更文件 Unified Diff 列表 */
  files?: WorkflowStageFileDiff[];
}

/** 闭环编排流水线完整运行实例 */
export interface WorkflowRun {
  id: string;
  sessionId: string;
  workspaceId: string;
  turnId: string;
  mode: WorkflowRunMode;
  prompt: string;
  status: WorkflowRunStatus;
  currentPhase: string;
  round: number;
  maxRounds: number;
  profileSnapshot: OrchestrationProfile;
  specMd: string;
  tasksMd: string;
  reviews: WorkflowReviewRound[];
  stages: WorkflowStageRecord[];
  finalReportMd: string;
  haltReason: WorkflowHaltReason | null;
  checkpointIds: string[];
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  /** 可选扩展：启动时冻结的编排拓扑图快照 */
  graphSnapshot?: WorkflowGraphRecord;
  /** 可选扩展：当前活跃流转连线 ID 列表 */
  activeEdgeIds?: string[];
  /** 可选扩展：是否处于审测失败回跳状态 */
  loopTriggered?: boolean;
}

/** SSE：闭环流水线状态实时更新事件载荷 */
export interface SseWorkflowUpdatedPayload {
  sessionId: string;
  turnId: string;
  run: WorkflowRun;
}

/* ============================================================================
   可视化编排图文档与运行态三泳道轨迹契约
   ============================================================================ */

/** 编排图节点类型 */
export type WorkflowGraphNodeType = "role" | "gate" | "merge";

/** 编排图节点权限与隔离模式 */
export type WorkflowGraphPermission = "read_only" | "worktree_write" | "approval" | "checkpoint";

/** 编排图连线语义类型 */
export type WorkflowGraphEdgeKind = "normal" | "loop";

/** 编排图节点定义 */
export interface WorkflowGraphNode {
  id: string;
  type: WorkflowGraphNodeType;
  role: OrchestrationRoleId | "custom" | "gate" | "merge" | "delivery";
  title: string;
  icon: string;
  x: number;
  y: number;
  harnessId: HarnessId;
  modelId: string;
  permission: WorkflowGraphPermission;
  worktreeGroup?: boolean;
  prompt?: string;
  requireApproval?: boolean;
  invariant?: string;
  onFail?: "block" | `loop-to:${string}`;
  maxRounds?: number;
  reasoning?: ReasoningLevel;
}

/** 编排图有向边定义 */
export interface WorkflowGraphEdge {
  id: string;
  from: string;
  to: string;
  kind: WorkflowGraphEdgeKind;
  label: string;
}

/** 持久化编排图文档记录 */
export interface WorkflowGraphRecord {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  presetId?: string;
  nodes: WorkflowGraphNode[];
  edges: WorkflowGraphEdge[];
  updatedAt: string;
}

/** 全局编排图集合状态 */
export interface WorkflowGraphsState {
  activeGraphId: string;
  graphs: WorkflowGraphRecord[];
}

/** 新建/克隆自定义编排图请求体 */
export interface CreateWorkflowGraphInput {
  name: string;
  description?: string;
  sourceGraphId?: string;
  nodes?: WorkflowGraphNode[];
  edges?: WorkflowGraphEdge[];
  activate?: boolean;
}

/** 更新编排图请求体 */
export interface UpdateWorkflowGraphInput {
  name?: string;
  description?: string;
  nodes?: WorkflowGraphNode[];
  edges?: WorkflowGraphEdge[];
  activate?: boolean;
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

/** 运行态三泳道标识 */
export type WorkflowTraceLane = "input" | "model" | "tool";

/** 单条三泳道执行轨迹记录 */
export interface WorkflowTraceEntry {
  id: string;
  lane: WorkflowTraceLane;
  title: string;
  status: "running" | "ok" | "error";
  startedAt: string;
  finishedAt?: string;
  durationMs: number;
  payload?: string;
}

/** 阶段关联文件 Diff 记录 */
export interface WorkflowStageFileDiff {
  filePath: string;
  additions: number;
  deletions: number;
  diffText?: string;
}
