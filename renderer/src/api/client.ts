import { readArtifactStream } from "./artifact-stream.ts";
import type { VersionStorage, VersionStorageReminder, VersionReminderHistoryEntry, MoveResult, FileVersions, VersionDiff, HistoryEvent, FileCatalog, ArtifactPreview, DatabaseStats, StorageDeletion, StorageBatchDeletion, StorageOverview, StorageRetentionState, StorageRetentionRunResult, StreamEvents, TaskUsage, TaskBudgetDiagnosticsReport, TaskBudgetSnapshot, HistoryPage, Input, MessageQueue, SavedReview, SessionActivity, TurnActivityPage, WriteRecovery, TurnInputOperation, TurnInputReasonCode, TurnInputSnapshot, PromptPolishReasonCode, PromptPolishRequest, PromptPolishResult, UtilityUsageSummary, UtilityModelState, UtilityModelTarget, ComputerUseConfigPatchInput, ComputerUseDiagnostics, ComputerUseView, DesktopPermissionRefreshResult, DesktopPublicState, ModelsDevCatalogStatus, ModelSyncApplyResult, ModelSyncPreviewResult, UnifiedModelSpecItem, ApplyModelSyncInput, UpdateModelPricingInput, UpdateModelSpecInput } from "../types/contract";
import type {
  DagDecisionInput, DagModule, DagRolePreset, DagWorkflow, DagWorkflowReadinessBlocker, DagWorkflowReadinessWarning,
  DagWorkflowRecord, DagWorkflowRun, StartDagWorkflowInput,
} from "../../../src/shared/workflow-dag.ts";
/**
 * CreaOne 本地 Runtime HTTP 与 SSE 通信客户端
 * 统一处理鉴权请求头注入、标准错误码解包、Preload 配置读取及浏览器开发态回退
 */

import type {
  AbortSessionResult,
  AbortWorkflowResult,
  AcpHarnessPreset,
  ActBrowserInput,
  ActivateWorkflowGraphResult,
  AgentRuntimeConfig,
  AgentTaskRecord,
  AgentModelConnectionInput,
  PublicAgentModelConnection,
  ApiResponse,
  ApproveWorkflowInput,
  AttachmentCheckResult,
  AttachmentInput,
  AttachmentMeta,
  BrowserSessionState,
  CancelTaskResult,
  CheckUpdateInput,
  CheckpointCreatedPayload,
  CompactSessionInput,
  CompactSessionResult,
  CreateAcpHarnessInput,
  CreateMemoryInput,
  CreateSceneInput,
  CreateSessionInput,
  CreateWorkflowGraphInput,
  CreateWorkspaceInput,
  DeleteAcpHarnessResult,
  DeleteWorkflowGraphResult,
  DesktopConfig,
  DesktopConfigPatch,
  DiscardTaskResult,
  DraftPreview,
  DraftSubmitInput,
  DraftSubmitResult,
  DiscoverModelsInput,
  DiscoverModelsResult,
  ExportArtifactResult,
  ExportExcelInput,
  ExportWordInput,
  ExportWorkflowResult,
  ExternalSessionHarness,
  ExternalSessionImportResult,
  ExternalSessionPreview,
  ExternalSessionRef,
  ExternalSessionSummary,
  ExtensionPlugin,
  ExtensionSkill,
  ExtensionsData,
  ExplicitReasoningLevel,
  FastshAccelerationStatus,
  FileSnapshot,
  GitCheckpoint,
  GuidanceResult,
  HarnessHandoffResultPayload,
  HarnessId,
  HarnessInfo,
  HarnessUpgradeInfo,
  HarnessInstallResponse,
  HarnessSwitchedPayload,
  HarnessResumeFallbackPayload,
  HealthData,
  InstallPluginZipResult,
  ListModelContextWindowsResult,
  MagpieStatusData,
  McpServer,
  IdeaIntegrationView,
  MemoryItem,
  MemoryPatch,
  MergeTaskInput,
  MergeTaskResult,
  ModelCheckReport,
  VisionCheckReport,
  ModelContextWindowItem,
  ModelProvider,
  ObserveBrowserInput,
  OpenBrowserInput,
  OrchestrationPreflightInput,
  OrchestrationPreflightResult,
  OrchestrationPreset,
  OrchestrationProfile,
  OrchestrationProfilePatch,
  PendingApprovalRecord,
  PreviewResource,
  PreviewTicketResult,
  ProjectActionEnvironmentCheck,
  ResolveApprovalInput,
  ResolveApprovalResult,
  RevertCheckpointInput,
  RevertCheckpointResult,
  RevertSnapshotResult,
  RuntimeConfig,
  SaveWorkspaceProjectActionsInput,
  ScanSkillsResult,
  SceneConfig,
  SendMessageInput,
  SendMessageResult,
  Session,
  SessionEventRecord,
  SessionHandoffCard,
  SessionHandoffOption,
  SetModelContextWindowInput,
  SseApprovalRequiredPayload,
  SseApprovalResolvedPayload,
  SseArtifactPreviewPayload,
  SseBrowserHandoffRequiredPayload,
  SseBrowserHandoffResolvedPayload,
  SseBrowserStateUpdatedPayload,
  SseDesktopHandoffRequiredPayload,
  SseDesktopHandoffResolvedPayload,
  SseDesktopStateUpdatedPayload,
  SseHeartbeatPayload,
  SseReasoningDeltaPayload,
  SseContextStatusPayload,
  SseSessionCompactedPayload,
  SseSessionTitleUpdatedPayload,
  SseSnapshotCreatedPayload,
  SseSubagentCompletedPayload,
  SseSubagentStartedPayload,
  SseTextDeltaPayload,
  SseToolCallPayload,
  SseToolResultPayload,
  SseTurnCompletedPayload,
  SseTurnErrorPayload,
  SseTurnMetricsPayload,
  SseTurnStartedPayload,
  SseUserMessagePayload,
  SseWorkflowUpdatedPayload,
  SseWorkflowDeltaPayload,
  StartWorkflowInput,
  SwitchSessionHarnessInput,  SwitchSessionHarnessResult,
  SyncMagpieInput,
  SyncTeamBundleInput,
  TaskCompletedPayload,
  TaskOutOfScopePayload, TaskDraftSubmittedPayload,
  TaskDiscardedPayload,
  TaskDispatchedPayload,
  TaskHistory,
  TaskHistoryIssue,
  TaskHistoryRange,
  TaskHistoryStatus,
  TaskMergedPayload,
  TaskProgressPayload,
  TeamBundleConfig,
  TeamBundleSyncResult,
  TestMcpServerResult,
  UpdateCheckResult,
  UpdateConfig,
  UpdateConfigPatch,
  UpdateHarnessConfigInput,
  UpdateSceneInput,
  UpdateSessionInput,
  UpdateSkillStateInput,
  UpdateWorkflowGraphInput,
  UploadAttachmentInput,
  UpsertMcpServerInput,
  UpsertModelProviderInput,
  UpsertSkillInput,
  WorkflowGraphRecord,
  WorkflowGraphsState,
  WorkflowRun,
  WorkflowRetryStageInput,
  WorkflowRetryStageResult,
  Workspace,
  WorktreeReadyPayload
} from "../types/contract";
import type {
  AcceptProjectTaskInput, AssignProjectTaskInput,
  AssistantActionDraft, AssistantDraftConfirm, AssistantDraftConfirmResult, AssistantDraftCreate,
  AssistantEngineSpec, AssistantMemory, AssistantMemoryCreate, AssistantMemoryPatch,
  AssistantProfile, AssistantProfilePatch, AssistantProjectTaskCreate, AssistantTopic,
  AssistantTopicCreate, AssistantUsageSummary, AssistantWatch, AssistantWatchCreate, AssistantWatchPatch,
  CreateProjectTaskInput, ExecutionRun, ProjectTask,
} from "../types/contract";
import { INCREMENTAL_STREAM_EVENTS } from "../utils/streamBatch.ts";
import { SseFrameParser } from "../utils/sseParser.ts";

const DEV_STORAGE_KEY = "creaone.devRuntimeConfig";

/** 统一接口异常类，透传契约定义业务错误码（如 40901 冲突） */
export class ApiError extends Error {
  public readonly code: number;
  public readonly status: number;
  /** 执行中改方向与提示词润色等接口的稳定原因码；界面按它区分处理，不依赖文案。 */
  public readonly reason?: TurnInputReasonCode | PromptPolishReasonCode;
  /** 可选的结构化错误附带载荷（如 40911 回退确认时的候选模型信息）。 */
  public readonly data?: unknown;

  constructor(
    code: number,
    message: string,
    status = 500,
    reason?: TurnInputReasonCode | PromptPolishReasonCode,
    data?: unknown
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    if (reason) this.reason = reason;
    if (data !== undefined) this.data = data;
  }
}

export const TASK_HISTORY_TIMEOUT_MS = 12_000;
export const TASK_HISTORY_EXPORT_TIMEOUT_MS = 30_000;

/** 组合外部取消信号与请求超时，确保能准确区分用户取消和服务端超时。 */
function composeAbortSignal(external?: AbortSignal, timeoutMs?: number) {
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = timeoutMs && timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("请求超时", "TimeoutError"));
    }, timeoutMs)
    : undefined;
  return {
    signal: controller.signal,
    isTimeout: () => timedOut,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      if (external) external.removeEventListener("abort", onExternalAbort);
    }
  };
}

export interface TaskHistoryExportResult {
  csv: string;
  records: number;
  truncated: boolean;
  generatedAt: string;
}

/** 规范化 Base URL，确保拼接路径始终指向 /api/v1 */
function normalizeApiBase(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/api/v1")) return trimmed;
  return `${trimmed}/api/v1`;
}

/** 读取已保存的浏览器开发调试连接配置（仅开发态启用，生产构建剔除 localStorage 凭据回退） */
export function getSavedDevRuntimeConfig(): RuntimeConfig | null {
  if (!import.meta.env.DEV) return null;
  try {
    const raw = localStorage.getItem(DEV_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RuntimeConfig>;
    if (typeof parsed.baseUrl === "string" && parsed.baseUrl.trim()) {
      return {
        baseUrl: parsed.baseUrl.trim(),
        token: typeof parsed.token === "string" ? parsed.token.trim() : ""
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** 保存或清除浏览器开发调试连接配置（仅开发态启用） */
export function saveDevRuntimeConfig(config: RuntimeConfig | null): void {
  if (!import.meta.env.DEV) return;
  if (!config || !config.baseUrl.trim()) {
    localStorage.removeItem(DEV_STORAGE_KEY);
    return;
  }
  localStorage.setItem(
    DEV_STORAGE_KEY,
    JSON.stringify({
      baseUrl: config.baseUrl.trim(),
      token: config.token.trim()
    })
  );
}

/**
 * 解析运行时配置：
 * 1. 优先通过 Electron Preload window.creaoneHost.getRuntimeConfig()
 * 2. 回退到 localStorage 调试覆盖配置
 * 3. 回退到 Vite 环境变量 VITE_RUNTIME_URL / VITE_RUNTIME_TOKEN
 */
export async function resolveRuntimeConfig(): Promise<RuntimeConfig> {
  if (window.creaoneHost?.getRuntimeConfig) {
    try {
      const cfg = await window.creaoneHost.getRuntimeConfig();
      if (cfg && cfg.baseUrl) {
        return {
          baseUrl: cfg.baseUrl,
          token: cfg.token ?? ""
        };
      }
    } catch {
      // Preload 调用异常时继续尝试开发态环境变量回退
    }
  }

  const saved = getSavedDevRuntimeConfig();
  if (saved) return saved;

  const envUrl = import.meta.env.VITE_RUNTIME_URL ?? "";
  const envToken = import.meta.env.VITE_RUNTIME_TOKEN ?? "";
  return {
    baseUrl: envUrl || "http://127.0.0.1:47123",
    token: envToken
  };
}

/** 单例化的请求客户端类 */
class CreaOneApiClient {
  private config: RuntimeConfig = { baseUrl: "", token: "" };

  /** 更新当前客户端持有的运行时连接信息 */
  public setConfig(config: RuntimeConfig): void {
    this.config = {
      baseUrl: normalizeApiBase(config.baseUrl),
      token: config.token
    };
  }

  /** 获取当前标准化 Base URL */
  public getBaseUrl(): string {
    return this.config.baseUrl;
  }

  /** 获取全局唯一长期个人助手配置。 */
  public async assistantProfile(): Promise<AssistantProfile> {
    return this.request<AssistantProfile>("/assistant/profile");
  }

  /** 更新个人助手配置（支持 CAS expectedRevision）。 */
  public async updateAssistantProfile(input: AssistantProfilePatch): Promise<AssistantProfile> {
    return this.request<AssistantProfile>("/assistant/profile", {
      method: "PATCH", body: JSON.stringify(input),
    });
  }

  /** 获取当日个人助手预算与频率汇总。 */
  public async assistantUsage(day?: string): Promise<AssistantUsageSummary> {
    const query = day ? `?day=${encodeURIComponent(day)}` : "";
    return this.request<AssistantUsageSummary>(`/assistant/usage${query}`);
  }

  /** 获取全部个人助手话题（含唯一主对话）。 */
  public async assistantTopics(): Promise<AssistantTopic[]> {
    return this.request<AssistantTopic[]>("/assistant/topics");
  }

  /** 创建独立个人助手话题（可显式绑定已授权项目）。 */
  public async createAssistantTopic(input: AssistantTopicCreate = {}): Promise<AssistantTopic> {
    return this.request<AssistantTopic>("/assistant/topics", {
      method: "POST", body: JSON.stringify(input),
    });
  }

  /** 切换话题待生效底座或助手默认底座。 */
  public async switchAssistantEngine(
    sessionId: string,
    scope: "topic" | "default",
    engine: AssistantEngineSpec,
  ): Promise<{ topic?: AssistantTopic; profile?: AssistantProfile }> {
    return this.request(`/assistant/topics/${encodeURIComponent(sessionId)}/engine`, {
      method: "POST", body: JSON.stringify({ scope, engine }),
    });
  }

  /** 一键清除本话题临时覆盖与待生效切换，恢复助手默认底座。 */
  public async clearAssistantTopicEngine(sessionId: string): Promise<AssistantTopic> {
    return this.request<AssistantTopic>(`/assistant/topics/${encodeURIComponent(sessionId)}/engine`, {
      method: "DELETE",
    });
  }

  /** 获取单一权威表中的个人助手记忆。 */
  public async assistantMemories(query: { scope?: string; q?: string; includeExpired?: boolean } = {}): Promise<AssistantMemory[]> {
    const params = new URLSearchParams();
    if (query.scope) params.set("scope", query.scope);
    if (query.q) params.set("q", query.q);
    if (query.includeExpired) params.set("includeExpired", "1");
    const suffix = params.toString();
    return this.request<AssistantMemory[]>(`/assistant/memories${suffix ? `?${suffix}` : ""}`);
  }

  public async createAssistantMemory(input: AssistantMemoryCreate): Promise<AssistantMemory> {
    return this.request<AssistantMemory>("/assistant/memories", {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async updateAssistantMemory(id: string, input: AssistantMemoryPatch): Promise<AssistantMemory> {
    return this.request<AssistantMemory>(`/assistant/memories/${encodeURIComponent(id)}`, {
      method: "PATCH", body: JSON.stringify(input),
    });
  }

  public async deleteAssistantMemory(id: string): Promise<{ id: string }> {
    return this.request<{ id: string }>(`/assistant/memories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  /** 获取条件守望与周期检查列表。 */
  public async assistantWatches(): Promise<AssistantWatch[]> {
    return this.request<AssistantWatch[]>("/assistant/watches");
  }

  public async createAssistantWatch(input: AssistantWatchCreate): Promise<{ watch: AssistantWatch; duplicate: boolean }> {
    return this.request(`/assistant/watches`, {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async updateAssistantWatch(id: string, input: AssistantWatchPatch): Promise<AssistantWatch> {
    return this.request<AssistantWatch>(`/assistant/watches/${encodeURIComponent(id)}`, {
      method: "PATCH", body: JSON.stringify(input),
    });
  }

  public async deleteAssistantWatch(id: string): Promise<{ id: string }> {
    return this.request<{ id: string }>(`/assistant/watches/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  /** 持久化待确认草案列表与幂等确认/取消。 */
  public async assistantDrafts(topicId?: string): Promise<AssistantActionDraft[]> {
    const query = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
    return this.request<AssistantActionDraft[]>(`/assistant/drafts${query}`);
  }

  public async createAssistantDraft(input: AssistantDraftCreate): Promise<{ draft: AssistantActionDraft; duplicate: boolean }> {
    return this.request("/assistant/drafts", {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async confirmAssistantDraft(id: string, input: AssistantDraftConfirm = {}): Promise<AssistantDraftConfirmResult> {
    return this.request(`/assistant/drafts/${encodeURIComponent(id)}/confirm`, {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async cancelAssistantDraft(id: string, expectedRevision?: number): Promise<AssistantActionDraft> {
    return this.request(`/assistant/drafts/${encodeURIComponent(id)}/cancel`, {
      method: "POST", body: JSON.stringify(expectedRevision ? { expectedRevision } : {}),
    });
  }

  /** 目标明确且已授权时直接幂等创建/启动项目任务。 */
  public async createAssistantProjectTask(input: AssistantProjectTaskCreate): Promise<AssistantDraftConfirmResult> {
    return this.request("/assistant/project-tasks", {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async projectTasks(query: {
    workspaceId?: string; status?: string; q?: string; limit?: number; before?: string;
  } = {}): Promise<{ items: ProjectTask[]; total: number; nextBefore?: string }> {
    const params = new URLSearchParams();
    if (query.workspaceId) params.set("workspaceId", query.workspaceId);
    if (query.status) params.set("status", query.status);
    if (query.q) params.set("q", query.q);
    if (query.limit) params.set("limit", String(query.limit));
    if (query.before) params.set("before", query.before);
    const suffix = params.toString();
    return this.request(`/project-tasks${suffix ? `?${suffix}` : ""}`);
  }

  public async projectTask(id: string): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}`);
  }

  public async createProjectTask(input: CreateProjectTaskInput): Promise<ProjectTask> {
    return this.request<ProjectTask>("/project-tasks", { method: "POST", body: JSON.stringify(input) });
  }

  public async updateProjectTask(id: string, input: Record<string, unknown>, expectedRevision: number): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}`, {
      method: "PATCH", headers: { "If-Match": String(expectedRevision) }, body: JSON.stringify(input),
    });
  }

  public async archiveProjectTask(id: string, expectedRevision: number): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}/archive`, {
      method: "POST", body: JSON.stringify({ expectedRevision }),
    });
  }

  public async assignProjectTask(id: string, input: AssignProjectTaskInput): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}/assign`, {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async reassignProjectTask(id: string, input: AssignProjectTaskInput & { stopTimeoutMs?: number }): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}/reassign`, {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async startProjectTask(id: string, requestId: string, expectedRevision: number): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}/start`, {
      method: "POST", body: JSON.stringify({ requestId, expectedRevision }),
    });
  }

  public async verifyProjectTask(id: string, input: Record<string, unknown>): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}/verify`, {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async acceptProjectTask(id: string, input: AcceptProjectTaskInput): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}/accept`, {
      method: "POST", body: JSON.stringify(input),
    });
  }

  public async reworkProjectTask(id: string, expectedRevision: number, reason: string, requestId: string): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}/rework`, {
      method: "POST", body: JSON.stringify({ requestId, expectedRevision, reason }),
    });
  }

  public async cancelProjectTask(id: string, expectedRevision: number, reason: string, requestId: string): Promise<ProjectTask> {
    return this.request<ProjectTask>(`/project-tasks/${encodeURIComponent(id)}/cancel`, {
      method: "POST", body: JSON.stringify({ requestId, expectedRevision, reason }),
    });
  }

  public async executionRuns(query: {
    taskId?: string; watchId?: string; sessionId?: string; status?: string; workspaceId?: string;
    limit?: number; before?: string;
  } = {}): Promise<{ items: ExecutionRun[]; nextBefore?: string }> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== "") params.set(key, String(value));
    }
    const suffix = params.toString();
    return this.request(`/execution-runs${suffix ? `?${suffix}` : ""}`);
  }

  /** 用已鉴权接口换取绑定会话、资源和版本的短时只读票据。 */
  public async previewTickets(sessionId: string, resources: PreviewResource[]): Promise<PreviewTicketResult[]> {
    const result = await this.request<{ tickets: PreviewTicketResult[] }>(
      `/sessions/${encodeURIComponent(sessionId)}/previews`,
      { method: "POST", body: JSON.stringify({ resources }) }
    );
    return result.tickets.map(ticket => ({
      ...ticket,
      url: ticket.url.startsWith("/") ? new URL(ticket.url, this.config.baseUrl).toString() : ticket.url
    }));
  }

  /** 发起 REST 请求并校验契约响应包装 */
  private async request<T>(path: string, init: RequestInit = {}, preview?: (value: ArtifactPreview) => void): Promise<T> {
    if (!this.config.baseUrl) {
      throw new ApiError(50001, "本地 Runtime 地址尚未配置", 0);
    }

    const headers = new Headers(init.headers);
    if (preview) headers.set("Accept", "application/x-ndjson");
    if (this.config.token) {
      headers.set("Authorization", `Bearer ${this.config.token}`);
    }
    if (init.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    let response: Response;
    try {
      response = await fetch(`${this.config.baseUrl}${path}`, {
        ...init,
        headers
      });
    } catch (err) {
      if (init.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : "网络请求失败";
      throw new ApiError(50001, `无法连接到本地 Runtime（${msg}）`, 0);
    }

    let payload: ApiResponse<T> | null = null;
    if (preview && response.body && response.headers.get("Content-Type")?.startsWith("application/x-ndjson")) {
      payload = await readArtifactStream<T>(response.body, preview);
    } else {
      try {
        payload = (await response.json()) as ApiResponse<T>;
      } catch {
        throw new ApiError(50001, `服务端返回了非 JSON 响应（HTTP ${response.status}）`, response.status);
      }
    }

    if (!response.ok || !payload || payload.code !== 0) {
      const code = payload?.code ?? (response.status === 409 ? 40901 : 50001);
      const message = payload?.message || `请求失败（HTTP ${response.status}）`;
      throw new ApiError(code, message, response.status, payload?.reason, payload?.data);
    }

    return payload.data;
  }

  /** 读取非 JSON 的本地导出响应，并保留服务端返回的截断元数据。 */
  private async requestText(path: string, init: RequestInit = {}): Promise<{ text: string; response: Response }> {
    if (!this.config.baseUrl) {
      throw new ApiError(50001, "本地 Runtime 地址尚未配置", 0);
    }
    const headers = new Headers(init.headers);
    if (this.config.token) headers.set("Authorization", `Bearer ${this.config.token}`);
    let response: Response;
    try {
      response = await fetch(`${this.config.baseUrl}${path}`, { ...init, headers });
    } catch (err) {
      if (init.signal?.aborted || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"))) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : "网络请求失败";
      throw new ApiError(50001, `无法连接到本地 Runtime（${msg}）`, 0);
    }
    if (!response.ok) {
      let message = `请求失败（HTTP ${response.status}）`;
      let code = response.status === 409 ? 40901 : 50001;
      try {
        const payload = await response.json() as ApiResponse<unknown>;
        if (payload.message) message = payload.message;
        if (typeof payload.code === "number") code = payload.code;
      } catch {
        // 错误响应无法解析时保留 HTTP 状态说明。
      }
      throw new ApiError(code, message, response.status);
    }
    return { text: await response.text(), response };
  }

  /** 发起单次提示词润色请求（无状态文本转换，支持 AbortSignal 主动取消） */
  public polishPrompt(input: PromptPolishRequest, signal?: AbortSignal): Promise<PromptPolishResult> {
    return this.request<PromptPolishResult>("/composer/polish", {
      method: "POST",
      body: JSON.stringify(input),
      signal
    });
  }

  /** 查询独立辅助小模型用量汇总（不污染主对话统计） */
  public getUtilityUsageSummary(
    params: { kind?: string; limit?: number } = {},
    signal?: AbortSignal
  ): Promise<UtilityUsageSummary> {
    const query = new URLSearchParams();
    if (params.kind) query.set("kind", params.kind);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    const qs = query.toString();
    return this.request<UtilityUsageSummary>(`/utility-usage/summary${qs ? `?${qs}` : ""}`, { signal });
  }

  /* -------------------- 接口 1：健康检查 -------------------- */
  public getHealth(): Promise<HealthData> {
    return this.request<HealthData>("/health");
  }

  /* -------------------- 接口 2：工作空间 -------------------- */
  public listWorkspaces(): Promise<Workspace[]> {
    return this.request<Workspace[]>("/workspaces");
  }

  public createWorkspace(input: CreateWorkspaceInput): Promise<Workspace> {
    return this.request<Workspace>("/workspaces", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public reorderWorkspaces(ids: string[]): Promise<Workspace[]> {
    return this.request<Workspace[]>("/workspaces/order", {
      method: "PATCH",
      body: JSON.stringify({ ids })
    });
  }

  public deleteWorkspace(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/workspaces/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  public getWorkspaceProjectActions(workspaceId: string): Promise<import("../types/contract").WorkspaceProjectActionsResponse> {
    return this.request<import("../types/contract").WorkspaceProjectActionsResponse>(
      `/workspaces/${encodeURIComponent(workspaceId)}/project-actions`
    );
  }

  public saveWorkspaceProjectActions(
    workspaceId: string,
    input: SaveWorkspaceProjectActionsInput
  ): Promise<import("../types/contract").WorkspaceProjectActionsResponse> {
    return this.request<import("../types/contract").WorkspaceProjectActionsResponse>(
      `/workspaces/${encodeURIComponent(workspaceId)}/project-actions`,
      {
        method: "PATCH",
        body: JSON.stringify(input)
      }
    );
  }

  public checkWorkspaceProjectActions(
    workspaceId: string,
    input?: { jdkHome?: string; mavenHome?: string; modulePath?: string }
  ): Promise<ProjectActionEnvironmentCheck> {
    return this.request<ProjectActionEnvironmentCheck>(
      `/workspaces/${encodeURIComponent(workspaceId)}/project-actions/check`,
      {
        method: "POST",
        body: JSON.stringify(input ?? {})
      }
    );
  }

  /* -------------------- 接口 3：会话管理与 FTS5 搜索 -------------------- */
  public listSessions(params?: { workspaceId?: string; q?: string }, signal?: AbortSignal): Promise<Session[]> {
    const query = new URLSearchParams();
    if (params?.workspaceId) query.set("workspaceId", params.workspaceId);
    if (params?.q) query.set("q", params.q);
    const qs = query.toString();
    return this.request<Session[]>(`/sessions${qs ? `?${qs}` : ""}`, { signal });
  }

  public getSession(id: string): Promise<Session> {
    return this.request<Session>(`/sessions/${encodeURIComponent(id)}`);
  }

  public createSession(input: CreateSessionInput): Promise<Session> {
    return this.request<Session>("/sessions", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public listExternalSessions(input: {
    harnessId: ExternalSessionHarness;
    q?: string;
    cursor?: string;
    limit?: number;
  }, signal?: AbortSignal): Promise<{ sessions: ExternalSessionSummary[]; nextCursor?: string }> {
    const query = new URLSearchParams({ harnessId: input.harnessId });
    if (input.q?.trim()) query.set("q", input.q.trim());
    if (input.cursor) query.set("cursor", input.cursor);
    if (input.limit) query.set("limit", String(input.limit));
    return this.request(`/external-sessions?${query.toString()}`, { signal });
  }

  public previewExternalSession(
    input: ExternalSessionRef & { cursor?: string; limit?: number },
    signal?: AbortSignal
  ): Promise<ExternalSessionPreview> {
    return this.request<ExternalSessionPreview>("/external-sessions/preview", {
      method: "POST",
      body: JSON.stringify(input),
      signal
    });
  }

  public importExternalSession(input: ExternalSessionRef & {
    workspaceId?: string;
    createWorkspace?: boolean;
    mode: "resume" | "history";
  }): Promise<ExternalSessionImportResult> {
    return this.request<ExternalSessionImportResult>("/external-sessions/import", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public updateSession(id: string, input: UpdateSessionInput): Promise<Session> {
    return this.request<Session>(`/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  public deleteSession(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  /* -------------------- 接口 4：会话历史事件 -------------------- */
  public historyPage(sessionId: string, before?: number, signal?: AbortSignal) {
    const query = "?view=compact" + (before === undefined ? "" : "&before=" + before);
    return this.request<HistoryPage & { usage: TaskUsage[] }>(`/sessions/${encodeURIComponent(sessionId)}/history${query}`, { signal });
  }

  public turnActivityPage(sessionId: string, turnId: string, offset = 0, limit = 80, signal?: AbortSignal) {
    const query = `?turnId=${encodeURIComponent(turnId)}&offset=${Math.max(0, Math.trunc(offset))}&limit=${Math.max(1, Math.min(200, Math.trunc(limit)))}`;
    return this.request<TurnActivityPage>(`/sessions/${encodeURIComponent(sessionId)}/turn-activity${query}`, { signal });
  }

  public artifactDetail<T>(sessionId: string, kind: "args" | "output" | "table" | "diff", id: string, signal: AbortSignal, query = "", preview?: (value: ArtifactPreview) => void) {
    return this.request<T>(`/sessions/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(id)}${query}`, { signal }, preview);
  }

  public listSessionEvents(sessionId: string): Promise<SessionEventRecord[]> {
    return this.request<SessionEventRecord[]>(`/sessions/${encodeURIComponent(sessionId)}/events`);
  }

  public listSessionHandoffOptions(sessionId: string): Promise<SessionHandoffOption[]> {
    return this.request<SessionHandoffOption[]>(`/sessions/${encodeURIComponent(sessionId)}/handoff-options`);
  }

  public getHandoffCard(sessionId: string, harnessId: HarnessId): Promise<SessionHandoffCard> {
    return this.request<SessionHandoffCard>(
      `/sessions/${encodeURIComponent(sessionId)}/handoff-card?harnessId=${encodeURIComponent(harnessId)}`
    );
  }

  public confirmHandoffSelection(sessionId: string, input: Input<"handoffConfirm">): Promise<SessionHandoffCard> {
    return this.request<SessionHandoffCard>(`/sessions/${encodeURIComponent(sessionId)}/handoff-confirm`, {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public cancelHandoffSelection(sessionId: string, input: Input<"handoffCancel">): Promise<SessionHandoffCard> {
    return this.request<SessionHandoffCard>(`/sessions/${encodeURIComponent(sessionId)}/handoff-cancel`, {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public listActivity(metrics = false): Promise<SessionActivity[]> {
    return this.request<SessionActivity[]>(metrics ? "/activity?metrics=1" : "/activity", { signal: AbortSignal.timeout(5000) });
  }

  public async taskHistory(range: TaskHistoryRange, options: {
    before?: string;
    query?: string;
    status?: TaskHistoryStatus | "all";
    issue?: TaskHistoryIssue | "all";
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}): Promise<TaskHistory> {
    const search = new URLSearchParams({ range });
    if (options.before) search.set("before", options.before);
    if (options.query) search.set("q", options.query);
    if (options.status && options.status !== "all") search.set("status", options.status);
    if (options.issue && options.issue !== "all") search.set("issue", options.issue);
    const composed = composeAbortSignal(options.signal, options.timeoutMs ?? TASK_HISTORY_TIMEOUT_MS);
    try {
      return await this.request<TaskHistory>("/activity/history?" + search.toString(), {
        signal: composed.signal
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (composed.isTimeout() || (error instanceof Error && error.name === "TimeoutError")) {
        throw new ApiError(50401, "读取任务历史超时，请检查本地运行状态后重试", 408);
      }
      throw error;
    } finally {
      composed.dispose();
    }
  }

  public async exportTaskHistory(range: TaskHistoryRange, options: {
    query?: string;
    status?: TaskHistoryStatus | "all";
    issue?: TaskHistoryIssue | "all";
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}): Promise<TaskHistoryExportResult> {
    const search = new URLSearchParams({ range });
    if (options.query) search.set("q", options.query);
    if (options.status && options.status !== "all") search.set("status", options.status);
    if (options.issue && options.issue !== "all") search.set("issue", options.issue);
    const composed = composeAbortSignal(options.signal, options.timeoutMs ?? TASK_HISTORY_EXPORT_TIMEOUT_MS);
    try {
      const { text, response } = await this.requestText("/activity/history/export?" + search.toString(), {
        signal: composed.signal
      });
      const parsedRecords = Number(response.headers.get("X-Creaone-Export-Records"));
      return {
        csv: text.startsWith("\uFEFF") ? text : `\uFEFF${text}`,
        records: Number.isSafeInteger(parsedRecords) && parsedRecords >= 0 ? parsedRecords : 0,
        truncated: response.headers.get("X-Creaone-Export-Truncated") === "1",
        generatedAt: response.headers.get("X-Creaone-Export-Generated-At") ?? new Date().toISOString()
      };
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (composed.isTimeout() || (error instanceof Error && error.name === "TimeoutError")) {
        throw new ApiError(50401, "导出任务历史超时，请缩小时间范围或筛选条件后重试", 408);
      }
      throw error;
    } finally {
      composed.dispose();
    }
  }

  public editReview(sessionId: string, input: Input<"reviewEdit">): Promise<SavedReview> {
    return this.request<SavedReview>(`/sessions/${encodeURIComponent(sessionId)}/reviews`, {
      method: "PATCH", body: JSON.stringify(input)
    });
  }

  /* -------------------- 接口 5 & 6：发送消息、附件上传与中断 -------------------- */
  public uploadAttachment(sessionId: string, input: UploadAttachmentInput): Promise<AttachmentMeta> {
    return this.request<AttachmentMeta>(`/sessions/${encodeURIComponent(sessionId)}/attachments`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public checkAttachments(
    sessionId: string,
    attachments: AttachmentInput[],
    harnessId?: string
  ): Promise<AttachmentCheckResult> {
    return this.request<AttachmentCheckResult>(`/sessions/${encodeURIComponent(sessionId)}/attachments/check`, {
      method: "POST",
      body: JSON.stringify({ attachments, ...(harnessId ? { harnessId } : {}) })
    });
  }

  public taskUsage(sessionId: string) {
    return this.request<TaskUsage[]>(`/sessions/${encodeURIComponent(sessionId)}/usage`);
  }

  public increaseTaskBudget(
    logicalTaskId: string,
    delta: {
      addedRequests?: number;
      addedInputTokens?: number;
      addedUncachedInputTokens?: number;
      addedCostUsd?: number;
      reason?: string;
    },
  ) {
    return this.request<TaskBudgetSnapshot>(`/task-budgets/${encodeURIComponent(logicalTaskId)}/increase`, {
      method: "POST",
      body: JSON.stringify(delta),
    });
  }

  public updateTaskBudgetLimits(
    logicalTaskId: string,
    patch: {
      maxTotalInputTokens?: number | null;
      maxUncachedInputTokens?: number | null;
      maxCostUsd?: number | null;
      reason?: string;
    },
  ) {
    return this.request<TaskBudgetSnapshot>(`/task-budgets/${encodeURIComponent(logicalTaskId)}/limits`, {
      method: "PUT",
      body: JSON.stringify(patch),
    });
  }

  public exportTaskBudgetDiagnostics(logicalTaskId: string): Promise<TaskBudgetDiagnosticsReport> {
    return this.request<TaskBudgetDiagnosticsReport>(`/task-budgets/${encodeURIComponent(logicalTaskId)}/diagnostics`);
  }

  public startNewSessionTask(sessionId: string): Promise<{ ok: true; sessionId: string; previousLogicalTaskId: string | null }> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/new-task`, { method: 'POST' });
  }

  public getQueue(sessionId: string) {
    return this.request<MessageQueue>(`/sessions/${encodeURIComponent(sessionId)}/queue`);
  }

  public enqueue(sessionId: string, input: SendMessageInput) {
    return this.request<MessageQueue>(`/sessions/${encodeURIComponent(sessionId)}/queue`, {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public enqueueWorkflow(sessionId: string, input: StartWorkflowInput) {
    return this.request<MessageQueue>(`/sessions/${encodeURIComponent(sessionId)}/queue/workflows`, {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public editQueue(sessionId: string, input: Input<"queueEdit">) {
    return this.request<MessageQueue>(`/sessions/${encodeURIComponent(sessionId)}/queue`, {
      method: "PATCH", body: JSON.stringify(input)
    });
  }

  public sendMessage(sessionId: string, input: SendMessageInput): Promise<SendMessageResult> {
    return this.request<SendMessageResult>(`/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public sendGuidance(sessionId: string, input: Input<"guidance">): Promise<GuidanceResult> {
    return this.request<GuidanceResult>(`/sessions/${encodeURIComponent(sessionId)}/guidance`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /** 只停止；带上正在展示的轮次时，迟到的停止不会波及后来启动的轮次。 */
  public abortSession(sessionId: string, turnId?: string): Promise<AbortSessionResult> {
    return this.request<AbortSessionResult>(`/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: "POST",
      ...(turnId ? { body: JSON.stringify({ turnId }) } : {})
    });
  }

  /* -------------------- 执行中改方向：停止当前轮并发送 -------------------- */
  public getTurnInput(sessionId: string): Promise<TurnInputSnapshot> {
    return this.request<TurnInputSnapshot>(`/sessions/${encodeURIComponent(sessionId)}/turn-input`);
  }

  public stopAndSend(sessionId: string, input: Input<"stopAndSend">): Promise<TurnInputOperation> {
    return this.request<TurnInputOperation>(`/sessions/${encodeURIComponent(sessionId)}/turn-input`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public getTurnInputOperation(sessionId: string, requestId: string): Promise<TurnInputOperation> {
    return this.request<TurnInputOperation>(
      `/sessions/${encodeURIComponent(sessionId)}/turn-input/operations/${encodeURIComponent(requestId)}`
    );
  }

  public resolveTurnInputOperation(
    sessionId: string,
    requestId: string,
    input: Input<"turnInputResolve">
  ): Promise<TurnInputOperation> {
    return this.request<TurnInputOperation>(
      `/sessions/${encodeURIComponent(sessionId)}/turn-input/operations/${encodeURIComponent(requestId)}/resolve`,
      { method: "POST", body: JSON.stringify(input) }
    );
  }

  /* -------------------- 接口 8：风险审批 -------------------- */
  public listPendingApprovals(sessionId: string, signal?: AbortSignal): Promise<PendingApprovalRecord[]> {
    return this.request<PendingApprovalRecord[]>(
      `/sessions/${encodeURIComponent(sessionId)}/approvals`,
      { signal }
    );
  }

  public resolveApproval(approvalId: string, input: ResolveApprovalInput): Promise<ResolveApprovalResult> {
    return this.request<ResolveApprovalResult>(`/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /* -------------------- 接口 9：代码快照与撤销 -------------------- */
  public listWriteRecovery(sessionId: string): Promise<WriteRecovery[]> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/write-recovery`);
  }

  public resolveWrite(sessionId: string, id: string, input: Input<"recoverWrite">): Promise<{ applied: boolean }> {
    return this.request(`/sessions/${encodeURIComponent(sessionId)}/write-recovery/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public versionStorage(sessionId: string, input: Input<"versionStorage">, signal?: AbortSignal) {
    return this.request<VersionStorage>(`/sessions/${encodeURIComponent(sessionId)}/versions/storage`, {
      method: "POST", signal, body: JSON.stringify(input)
    });
  }

  public versionMove(sessionId: string, input: Input<"versionMove">, signal?: AbortSignal) {
    return this.request<MoveResult>(`/sessions/${encodeURIComponent(sessionId)}/versions/move`, {
      method: "POST", signal, body: JSON.stringify(input)
    });
  }

  public fileVersions(sessionId: string, path: string, signal: AbortSignal) {
    return this.request<FileVersions>(`/sessions/${encodeURIComponent(sessionId)}/versions?path=${encodeURIComponent(path)}`, { signal });
  }

  public versionDiff(sessionId: string, path: string, version: string, signal: AbortSignal, base?: string,
    view?: { sheet?: string; page?: number; pageSize?: number }) {
    return this.request<VersionDiff>(`/sessions/${encodeURIComponent(sessionId)}/versions/compare`, {
      method: "POST", signal, body: JSON.stringify({ path, version, base, ...view })
    });
  }

  public copyVersionDiff(sessionId: string, input: Input<"versionCopyDiff">) {
    return this.request<{ text: string; rows: number; truncated: boolean }>(
      `/sessions/${encodeURIComponent(sessionId)}/versions/copy-diff`, {
        method: "POST", body: JSON.stringify(input)
      });
  }

  public createVersion(sessionId: string, input: Input<"createVersion">) {
    return this.request<{ restored: boolean; path: string }>(`/sessions/${encodeURIComponent(sessionId)}/versions/create`, {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public restoreVersion(sessionId: string, input: Input<"restoreVersion">) {
    return this.request<{ restored: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/versions/restore`, {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public sourceTurn(sessionId: string, turnId: string, signal: AbortSignal) {
    return this.request<HistoryEvent[]>(`/sessions/${encodeURIComponent(sessionId)}/source-turn?turnId=${encodeURIComponent(turnId)}`, { signal });
  }

  public listSessionFiles(sessionId: string, signal: AbortSignal): Promise<FileCatalog> {
    return this.request<FileCatalog>(`/sessions/${encodeURIComponent(sessionId)}/files`, { signal });
  }

  public listSnapshots(sessionId: string, signal?: AbortSignal): Promise<FileSnapshot[]> {
    return this.request<FileSnapshot[]>(`/sessions/${encodeURIComponent(sessionId)}/snapshots?view=compact`, { signal });
  }

  public revertSnapshot(snapshotId: string, force = false): Promise<RevertSnapshotResult> {
    return this.request<RevertSnapshotResult>(`/snapshots/${encodeURIComponent(snapshotId)}/revert`, {
      method: "POST",
      body: JSON.stringify({ force })
    });
  }

  public revertTurn(sessionId: string, turnId: string, force = false): Promise<RevertSnapshotResult> {
    return this.request<RevertSnapshotResult>(
      `/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/revert`,
      {
        method: "POST",
        body: JSON.stringify({ force })
      }
    );
  }

  /* -------------------- M1：多 Harness 控制面与 Git Checkpoint -------------------- */
  public listHarnesses(refresh = false): Promise<HarnessInfo[]> {
    return this.request<HarnessInfo[]>(refresh ? "/harnesses?refresh=1" : "/harnesses");
  }

  /** 检测外部 Agent 引擎版本更新（联网核对 npm 最新版本，仅提示不安装） */
  public checkHarnessUpdates(): Promise<HarnessUpgradeInfo[]> {
    return this.request<HarnessUpgradeInfo[]>("/harnesses/updates");
  }

  /** 获取已脱敏的运行时结构化诊断报告（仅含元信息与错误分类，不含密钥/正文/参数）。 */
  public getRuntimeDiagnostics(): Promise<import("../../../src/shared/contract").RuntimeDiagnosticsReport> {
    return this.request("/app/diagnostics/runtime");
  }

  /** 一键安装外部 Agent 引擎（后端执行固定的 npm 全局安装命令） */
  public installHarness(id: HarnessId, upgrade = false): Promise<HarnessInstallResponse> {
    return this.request<HarnessInstallResponse>(`/harnesses/${encodeURIComponent(id)}/${upgrade ? "upgrade" : "install"}`, {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  public probeHarness(id: HarnessId): Promise<HarnessInfo> {
    return this.request<HarnessInfo>(`/harnesses/${encodeURIComponent(id)}/probe`, {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  public updateHarnessConfig(id: HarnessId, input: UpdateHarnessConfigInput): Promise<HarnessInfo> {
    return this.request<HarnessInfo>(`/harnesses/${encodeURIComponent(id)}/config`, {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  public listAcpPresets(): Promise<AcpHarnessPreset[]> {
    return this.request<AcpHarnessPreset[]>("/harnesses/acp/presets");
  }

  public createAcpHarness(input: CreateAcpHarnessInput): Promise<HarnessInfo> {
    return this.request<HarnessInfo>("/harnesses/acp", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public deleteAcpHarness(id: HarnessId): Promise<DeleteAcpHarnessResult> {
    return this.request<DeleteAcpHarnessResult>(`/harnesses/acp/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  public switchSessionHarness(
    sessionId: string,
    input: SwitchSessionHarnessInput
  ): Promise<SwitchSessionHarnessResult> {
    return this.request<SwitchSessionHarnessResult>(
      `/sessions/${encodeURIComponent(sessionId)}/harness`,
      {
        method: "POST",
        body: JSON.stringify(input)
      }
    );
  }

  public listCheckpoints(sessionId: string, signal?: AbortSignal): Promise<GitCheckpoint[]> {
    return this.request<GitCheckpoint[]>(`/sessions/${encodeURIComponent(sessionId)}/checkpoints?view=compact`, { signal });
  }

  public revertCheckpoint(
    sessionId: string,
    checkpointId: string,
    input: RevertCheckpointInput = { force: false }
  ): Promise<RevertCheckpointResult> {
    return this.request<RevertCheckpointResult>(
      `/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/revert`,
      {
        method: "POST",
        body: JSON.stringify(input)
      }
    );
  }

  /* -------------------- M2 & M3：多 Agent 派单任务与 Worktree 合并 -------------------- */
  public listSessionTasks(sessionId: string, signal?: AbortSignal): Promise<AgentTaskRecord[]> {
    return this.request<AgentTaskRecord[]>(`/sessions/${encodeURIComponent(sessionId)}/tasks?view=compact`, { signal });
  }

  public cancelSessionTask(sessionId: string, taskId: string): Promise<CancelTaskResult> {
    return this.request<CancelTaskResult>(
      `/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({})
      }
    );
  }

  public mergeSessionTask(
    sessionId: string,
    taskId: string,
    input: MergeTaskInput = { force: false }
  ): Promise<MergeTaskResult> {
    return this.request<MergeTaskResult>(
      `/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/merge`,
      {
        method: "POST",
        body: JSON.stringify(input)
      }
    );
  }

  public discardSessionTask(sessionId: string, taskId: string): Promise<DiscardTaskResult> {
    return this.request<DiscardTaskResult>(
      `/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/discard`,
      {
        method: "POST",
        body: JSON.stringify({})
      }
    );
  }

  /** 只读预览受管工作树里的试改：目标分支、候选范围与不带入的文件。 */
  public previewSessionTaskDraft(sessionId: string, taskId: string): Promise<DraftPreview> {
    return this.request<DraftPreview>(
      `/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/draft`
    );
  }

  /** 用户确认预览后把试改冻结为候选；预览过期时返回 40901，需要重新预览。 */
  public submitSessionTaskDraft(
    sessionId: string,
    taskId: string,
    input: DraftSubmitInput
  ): Promise<DraftSubmitResult> {
    return this.request<DraftSubmitResult>(
      `/sessions/${encodeURIComponent(sessionId)}/tasks/${encodeURIComponent(taskId)}/draft`,
      {
        method: "POST",
        body: JSON.stringify(input)
      }
    );
  }

  /* -------------------- 接口 10：模型配置 -------------------- */
  public listModels(): Promise<ModelProvider[]> {
    return this.request<ModelProvider[]>("/models");
  }

  public listAgentModelConnections(): Promise<PublicAgentModelConnection[]> {
    return this.request<PublicAgentModelConnection[]>("/agent-model-connections");
  }

  public saveAgentModelConnection(
    input: AgentModelConnectionInput,
    id?: string
  ): Promise<PublicAgentModelConnection> {
    return this.request<PublicAgentModelConnection>(
      id ? `/agent-model-connections/${encodeURIComponent(id)}` : "/agent-model-connections",
      { method: id ? "PUT" : "POST", body: JSON.stringify(input) }
    );
  }

  public deleteAgentModelConnection(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/agent-model-connections/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  /** 用户点选后才调用：会向该模型发送最多三次极短的真实请求，可能产生少量 API 费用。 */
  public testAgentModelConnection(id: string, modelId: string): Promise<ModelCheckReport> {
    return this.request(`/agent-model-connections/${encodeURIComponent(id)}/test`, {
      method: "POST", body: JSON.stringify({ modelId })
    });
  }

  /** 用户点选后才调用：使用程序合成小图检测图片理解能力，可能消耗少量 Token。 */
  public testAgentModelConnectionVision(id: string, modelId: string): Promise<VisionCheckReport> {
    return this.request(`/agent-model-connections/${encodeURIComponent(id)}/test-vision`, {
      method: "POST", body: JSON.stringify({ modelId })
    });
  }

  public discoverAgentModelConnection(id: string): Promise<{ updated: boolean }> {
    return this.request(`/agent-model-connections/${encodeURIComponent(id)}/discover`, {
      method: "POST"
    });
  }

  public upsertModel(input: UpsertModelProviderInput): Promise<ModelProvider> {
    return this.request<ModelProvider>("/models", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public getUtilityModelState(): Promise<UtilityModelState> {
    return this.request<UtilityModelState>("/models/utility");
  }

  public setUtilityModel(target: UtilityModelTarget): Promise<UtilityModelState> {
    return this.request<UtilityModelState>("/models/utility", {
      method: "PUT",
      body: JSON.stringify(target)
    });
  }

  /* -------------------- 电脑操作 -------------------- */
  public getComputerUse(): Promise<ComputerUseView> {
    return this.request<ComputerUseView>("/computer-use");
  }

  public patchComputerUse(patch: ComputerUseConfigPatchInput): Promise<ComputerUseView> {
    return this.request<ComputerUseView>("/computer-use", { method: "PATCH", body: JSON.stringify(patch) });
  }

  /** 不传 sessionId 时停止所有会话正在进行的电脑操作。 */
  public stopComputerUse(sessionId?: string): Promise<unknown> {
    return this.request("/computer-use/stop", { method: "POST", body: JSON.stringify(sessionId ? { sessionId } : {}) });
  }

  public clearComputerUseGrants(): Promise<ComputerUseView> {
    return this.request<ComputerUseView>("/computer-use/clear-grants", { method: "POST", body: "{}" });
  }

  public acknowledgeComputerUseQuarantine(): Promise<{ acknowledged: boolean }> {
    return this.request<{ acknowledged: boolean }>("/computer-use/quarantine", { method: "POST", body: "{}" });
  }

  /** 设置页自检：只验证 helper 握手、权限与应用枚举，不读取窗口内容。 */
  public runComputerUseDiagnostics(): Promise<ComputerUseDiagnostics> {
    return this.request<ComputerUseDiagnostics>("/computer-use/diagnostics", { method: "POST", body: "{}" });
  }

  /** 刷新系统权限并按需安全重启原生 helper，不要求重启整个 CreaOne 应用。 */
  public refreshComputerUsePermissions(input: { restartHelper?: boolean; sessionId?: string } = {}): Promise<DesktopPermissionRefreshResult> {
    return this.request<DesktopPermissionRefreshResult>("/computer-use/permissions/refresh", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  public getDesktopState(sessionId: string, signal?: AbortSignal): Promise<DesktopPublicState> {
    return this.request<DesktopPublicState>(`/computer-use/sessions/${encodeURIComponent(sessionId)}`, { signal });
  }

  public resolveDesktopHandoff(sessionId: string, action: "resume" | "cancel"): Promise<DesktopPublicState> {
    return this.request<DesktopPublicState>(`/computer-use/sessions/${encodeURIComponent(sessionId)}/handoff`, {
      method: "POST",
      body: JSON.stringify({ action }),
    });
  }

  public revokeDesktopGrant(sessionId: string): Promise<DesktopPublicState> {
    return this.request<DesktopPublicState>(`/computer-use/sessions/${encodeURIComponent(sessionId)}/revoke`, {
      method: "POST",
      body: "{}",
    });
  }

  public clearUtilityModel(): Promise<UtilityModelState> {
    return this.request<UtilityModelState>("/models/utility", { method: "DELETE" });
  }

  public testUtilityModel(target: UtilityModelTarget): Promise<ModelCheckReport> {
    return this.request<ModelCheckReport>("/models/utility/test", {
      method: "POST",
      body: JSON.stringify(target)
    });
  }

  /** 用户点选后才调用：使用程序合成小图检测全局辅助模型图片理解能力，可能消耗少量 Token。 */
  public testUtilityModelVision(target: UtilityModelTarget): Promise<VisionCheckReport> {
    return this.request<VisionCheckReport>("/models/utility/test-vision", {
      method: "POST",
      body: JSON.stringify(target)
    });
  }

  public setModelReasoning(
    providerId: string,
    modelId: string,
    levels: ExplicitReasoningLevel[]
  ): Promise<ModelProvider> {
    return this.request<ModelProvider>(`/models/${encodeURIComponent(providerId)}/reasoning`, {
      method: "PUT",
      body: JSON.stringify({ modelId, levels })
    });
  }

  public deleteModel(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/models/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  /** 用户点选后才调用：会向该模型发送最多三次极短的真实请求，可能产生少量 API 费用。 */
  public testModel(id: string, modelId?: string): Promise<ModelCheckReport> {
    return this.request<ModelCheckReport>(`/models/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify(modelId ? { modelId } : {})
    });
  }

  /** 用户点选后才调用：使用程序合成小图检测图片理解能力，不读屏幕或本地文件，可能消耗少量 Token。 */
  public testModelVision(id: string, modelId?: string): Promise<VisionCheckReport> {
    return this.request<VisionCheckReport>(`/models/${encodeURIComponent(id)}/test-vision`, {
      method: "POST",
      body: JSON.stringify(modelId ? { modelId } : {})
    });
  }

  public discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsResult> {
    return this.request<DiscoverModelsResult>("/models/discover", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public listModelContextWindows(): Promise<ListModelContextWindowsResult> {
    return this.request<ListModelContextWindowsResult>("/models/context-windows");
  }

  public setModelContextWindow(input: SetModelContextWindowInput): Promise<ModelContextWindowItem> {
    return this.request<ModelContextWindowItem>("/models/context-windows", {
      method: "PUT",
      body: JSON.stringify(input)
    });
  }

  public listModelSpecs(): Promise<{ catalogStatus: ModelsDevCatalogStatus; items: UnifiedModelSpecItem[] }> {
    return this.request<{ catalogStatus: ModelsDevCatalogStatus; items: UnifiedModelSpecItem[] }>("/models/specs");
  }

  public modelsDevCatalogStatus(): Promise<ModelsDevCatalogStatus> {
    return this.request<ModelsDevCatalogStatus>("/models/catalog/status");
  }

  public refreshModelsDevCatalog(): Promise<ModelsDevCatalogStatus> {
    return this.request<ModelsDevCatalogStatus>("/models/catalog/refresh", { method: "POST" });
  }

  public updateModelSpec(providerId: string, input: UpdateModelSpecInput): Promise<UnifiedModelSpecItem> {
    return this.request<UnifiedModelSpecItem>(`/models/${encodeURIComponent(providerId)}/spec`, {
      method: "PUT",
      body: JSON.stringify(input)
    });
  }

  public updateModelPricing(providerId: string, input: UpdateModelPricingInput): Promise<UnifiedModelSpecItem> {
    return this.request<UnifiedModelSpecItem>(`/models/${encodeURIComponent(providerId)}/pricing`, {
      method: "PUT",
      body: JSON.stringify(input)
    });
  }

  public previewModelSync(providerId: string): Promise<ModelSyncPreviewResult> {
    return this.request<ModelSyncPreviewResult>(`/models/${encodeURIComponent(providerId)}/sync-preview`, {
      method: "POST"
    });
  }

  public applyModelSync(providerId: string, input: ApplyModelSyncInput): Promise<ModelSyncApplyResult> {
    return this.request<ModelSyncApplyResult>(`/models/${encodeURIComponent(providerId)}/sync-apply`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /* -------------------- 接口 11：插件与 Skill -------------------- */
  public listExtensions(): Promise<ExtensionsData> {
    return this.request<ExtensionsData>("/extensions");
  }

  public togglePlugin(id: string, enabled: boolean): Promise<ExtensionPlugin> {
    return this.request<ExtensionPlugin>(`/extensions/plugins/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled })
    });
  }

  public upsertSkill(input: UpsertSkillInput): Promise<ExtensionSkill> {
    return this.request<ExtensionSkill>("/extensions/skills", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public scanSkills(workspaceId?: string): Promise<ScanSkillsResult> {
    return this.request<ScanSkillsResult>("/extensions/skills/scan", {
      method: "POST",
      body: JSON.stringify(workspaceId ? { workspaceId } : {})
    });
  }

  public updateSkillState(id: string, input: UpdateSkillStateInput): Promise<ExtensionSkill> {
    return this.request<ExtensionSkill>(`/extensions/skills/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  /* -------------------- 契约扩展 J：.zip 插件热安装与团队配置包 -------------------- */
  public installPluginZip(fileName: string, base64Data: string): Promise<InstallPluginZipResult> {
    return this.request<InstallPluginZipResult>("/extensions/plugins/install", {
      method: "POST",
      body: JSON.stringify({ fileName, base64Data })
    });
  }

  public reloadPlugins(): Promise<ExtensionsData> {
    return this.request<ExtensionsData>("/extensions/plugins/reload", {
      method: "POST"
    });
  }

  public deletePlugin(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/extensions/plugins/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  public getTeamBundleConfig(): Promise<TeamBundleConfig> {
    return this.request<TeamBundleConfig>("/extensions/team-bundle");
  }

  public syncTeamBundle(input: SyncTeamBundleInput): Promise<TeamBundleSyncResult> {
    return this.request<TeamBundleSyncResult>("/extensions/team-bundle/sync", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /* -------------------- 接口 12：两级记忆 -------------------- */
  public listMemories(workspaceId?: string, signal?: AbortSignal): Promise<MemoryItem[]> {
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    return this.request<MemoryItem[]>(`/memories${qs}`, { signal });
  }

  public createMemory(input: CreateMemoryInput): Promise<MemoryItem> {
    return this.request<MemoryItem>("/memories", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public deleteMemory(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/memories/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  public updateMemory(id: string, patch: MemoryPatch): Promise<MemoryItem> {
    return this.request<MemoryItem>(`/memories/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch)
    });
  }

  /* -------------------- 接口 13：标准 MCP 服务管理 -------------------- */
  public listMcpServers(): Promise<McpServer[]> {
    return this.request<McpServer[]>("/mcp");
  }

  public upsertMcpServer(input: UpsertMcpServerInput): Promise<McpServer> {
    return this.request<McpServer>("/mcp", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public toggleMcpServer(id: string, enabled: boolean): Promise<McpServer> {
    return this.request<McpServer>(`/mcp/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled })
    });
  }

  public deleteMcpServer(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/mcp/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  public testMcpServer(id: string): Promise<TestMcpServerResult> {
    return this.request<TestMcpServerResult>(`/mcp/${encodeURIComponent(id)}/test`, {
      method: "POST"
    });
  }

  /* -------------------- 内置 IDEA MCP -------------------- */
  public getIdeaIntegration(): Promise<IdeaIntegrationView> {
    return this.request<IdeaIntegrationView>("/idea");
  }

  public enableIdeaIntegration(): Promise<IdeaIntegrationView> {
    return this.request<IdeaIntegrationView>("/idea/enable", { method: "POST" });
  }

  public disableIdeaIntegration(): Promise<IdeaIntegrationView> {
    return this.request<IdeaIntegrationView>("/idea/disable", { method: "POST" });
  }

  public scanIdeaIntegration(): Promise<IdeaIntegrationView> {
    return this.request<IdeaIntegrationView>("/idea/scan", { method: "POST" });
  }

  /* -------------------- 接口 14：Magpie 本地模型路由 -------------------- */
  public getMagpieStatus(refresh = false): Promise<MagpieStatusData> {
    return this.request<MagpieStatusData>(refresh ? "/magpie/status?refresh=1" : "/magpie/status");
  }

  public syncMagpieModels(input: SyncMagpieInput): Promise<ModelProvider> {
    return this.request<ModelProvider>("/magpie/sync", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /* -------------------- 接口组 15：会话上下文压缩 -------------------- */
  public compactSession(sessionId: string, input?: CompactSessionInput): Promise<CompactSessionResult> {
    return this.request<CompactSessionResult>(`/sessions/${encodeURIComponent(sessionId)}/compact`, {
      method: "POST",
      body: JSON.stringify(input ?? {})
    });
  }

  /* -------------------- 接口组 16：结构化办公预览与导出 -------------------- */
  public exportExcelArtifact(sessionId: string, payload: ExportExcelInput): Promise<ExportArtifactResult> {
    return this.request<ExportArtifactResult>(`/sessions/${encodeURIComponent(sessionId)}/export/${"eventId" in payload ? "table" : "excel"}`, {
      method: "POST",
      body: JSON.stringify(payload)
    });
  }

  public exportWordArtifact(sessionId: string, payload: ExportWordInput): Promise<ExportArtifactResult> {
    return this.request<ExportArtifactResult>(`/sessions/${encodeURIComponent(sessionId)}/export/word`, {
      method: "POST",
      body: JSON.stringify(payload)
    });
  }

  /* -------------------- Wave 2：双会话工作浏览器与人工接管 -------------------- */
  public getBrowserState(sessionId: string, signal?: AbortSignal): Promise<BrowserSessionState> {
    return this.request<BrowserSessionState>(`/sessions/${encodeURIComponent(sessionId)}/browser`, { signal });
  }

  public openBrowserUrl(sessionId: string, input: OpenBrowserInput): Promise<BrowserSessionState> {
    return this.request<BrowserSessionState>(`/sessions/${encodeURIComponent(sessionId)}/browser/open`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public observeBrowser(sessionId: string, input?: ObserveBrowserInput): Promise<BrowserSessionState> {
    return this.request<BrowserSessionState>(`/sessions/${encodeURIComponent(sessionId)}/browser/observe`, {
      method: "POST",
      body: JSON.stringify(input ?? {})
    });
  }

  public actBrowser(sessionId: string, input: ActBrowserInput): Promise<BrowserSessionState> {
    return this.request<BrowserSessionState>(`/sessions/${encodeURIComponent(sessionId)}/browser/act`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public setBrowserVisibility(sessionId: string, visible: boolean): Promise<BrowserSessionState> {
    return this.request<BrowserSessionState>(`/sessions/${encodeURIComponent(sessionId)}/browser/visibility`, {
      method: "POST",
      body: JSON.stringify({ visible })
    });
  }

  public closeBrowserPage(sessionId: string): Promise<BrowserSessionState> {
    return this.request<BrowserSessionState>(`/sessions/${encodeURIComponent(sessionId)}/browser/close`, {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  public resolveBrowserHandoff(sessionId: string, action: "resume" | "cancel"): Promise<BrowserSessionState> {
    return this.request<BrowserSessionState>(`/sessions/${encodeURIComponent(sessionId)}/browser/handoff/resolve`, {
      method: "POST",
      body: JSON.stringify({ action })
    });
  }

  public clearWorkBrowserStorage(): Promise<{ cleared: boolean }> {
    return this.request<{ cleared: boolean }>("/browser/work/clear", {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  /* -------------------- Wave 2：轻量检查更新 -------------------- */
  public getUpdateConfig(): Promise<UpdateConfig> {
    return this.request<UpdateConfig>("/app/update/config");
  }

  public saveUpdateConfig(input: UpdateConfigPatch): Promise<UpdateConfig> {
    return this.request<UpdateConfig>("/app/update/config", {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  /* -------------------- 本地存储与桌面配置 -------------------- */
  public databaseStats() {
    return this.request<DatabaseStats>("/app/storage");
  }

  public storageOverview(signal?: AbortSignal) {
    return this.request<StorageOverview>("/app/storage/overview", { signal });
  }

  public deleteStorageFile(input: Input<"storageDelete">) {
    return this.request<StorageDeletion>("/app/storage/delete", {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public deleteStorageFiles(input: Input<"storageDeleteBatch">) {
    return this.request<StorageBatchDeletion>("/app/storage/delete-batch", {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public storageRetention(signal?: AbortSignal) {
    return this.request<StorageRetentionState>("/app/storage/retention", { signal });
  }

  public manageStorageRetention(input: Input<"storageRetention">) {
    return this.request<StorageRetentionState | StorageRetentionRunResult>("/app/storage/retention", {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public storageReminder() {
    return this.request<VersionStorageReminder & { notify: boolean }>("/app/storage/reminder");
  }

  public recordStorageReminder(input: Input<"versionReminderRecord">) {
    return this.request<VersionReminderHistoryEntry>("/app/storage/reminders", {
      method: "POST", body: JSON.stringify(input)
    });
  }

  public compactDatabase() {
    return this.request<{ before: DatabaseStats; after: DatabaseStats }>("/app/storage/compact", { method: "POST" });
  }

  public getDesktopConfig(): Promise<DesktopConfig> {
    return this.request<DesktopConfig>("/app/desktop/config");
  }

  public saveDesktopConfig(input: DesktopConfigPatch): Promise<DesktopConfig> {
    return this.request<DesktopConfig>("/app/desktop/config", {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  public getCostDisplaySettings(): Promise<import("../types/contract").CostDisplaySettingsPayload> {
    return this.request<import("../types/contract").CostDisplaySettingsPayload>("/app/currency/config");
  }

  public saveCostDisplayConfig(input: import("../types/contract").CostDisplayConfigPatch): Promise<import("../types/contract").CostDisplaySettingsPayload> {
    return this.request<import("../types/contract").CostDisplaySettingsPayload>("/app/currency/config", {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  public refreshExchangeRates(): Promise<import("../types/contract").CostDisplaySettingsPayload> {
    return this.request<import("../types/contract").CostDisplaySettingsPayload>("/app/currency/refresh", {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  public checkAppUpdate(input?: CheckUpdateInput): Promise<UpdateCheckResult> {
    return this.request<UpdateCheckResult>("/app/update/check", {
      method: "POST",
      body: JSON.stringify(input ?? {})
    });
  }

  /* -------------------- 工作场景与 Agent 步数配置 -------------------- */
  public listScenes(): Promise<SceneConfig[]> {
    return this.request<SceneConfig[]>("/scenes");
  }

  public createScene(input: CreateSceneInput): Promise<SceneConfig> {
    return this.request<SceneConfig>("/scenes", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public updateScene(id: string, input: UpdateSceneInput): Promise<SceneConfig> {
    return this.request<SceneConfig>(`/scenes/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  public deleteScene(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/scenes/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  public getAgentConfig(): Promise<AgentRuntimeConfig> {
    return this.request<AgentRuntimeConfig>("/app/agent/config");
  }

  public getFastshStatus(): Promise<FastshAccelerationStatus> {
    return this.request<FastshAccelerationStatus>("/app/fastsh/status");
  }

  public saveAgentConfig(input: Partial<AgentRuntimeConfig>): Promise<AgentRuntimeConfig> {
    return this.request<AgentRuntimeConfig>("/app/agent/config", {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  /* -------------------- 接口 13：内置多 Agent 闭环编排流水线 -------------------- */

  /** 获取内置 4 套多 Agent 编排预设 */
  public listOrchestrationPresets(): Promise<OrchestrationPreset[]> {
    return this.request<OrchestrationPreset[]>("/orchestration/presets");
  }

  /** 自由编排的版本、角色和流程模块。所有运行都绑定一个不可变版本。 */
  public listDagTemplates(): Promise<DagWorkflowRecord[]> {
    return this.request<DagWorkflowRecord[]>("/orchestration/dags");
  }

  public saveDagTemplate(workflow: DagWorkflow): Promise<DagWorkflowRecord> {
    return this.request<DagWorkflowRecord>("/orchestration/dags", {
      method: "POST", body: JSON.stringify(workflow),
    });
  }

  public updateDagTemplate(graphId: string, expectedRevision: number, workflow: DagWorkflow): Promise<DagWorkflowRecord> {
    return this.request<DagWorkflowRecord>(`/orchestration/dags/${encodeURIComponent(graphId)}`, {
      method: "PUT", body: JSON.stringify({ expectedRevision, workflow }),
    });
  }

  public deleteDagTemplate(graphId: string): Promise<{ deleted: true }> {
    return this.request(`/orchestration/dags/${encodeURIComponent(graphId)}`, { method: "DELETE" });
  }

  public previewDagTemplate(workflow: DagWorkflow, prompt = "", sessionId = ""): Promise<{
    ok: boolean; issues: Array<{ code: string; message: string; nodeId?: string }>;
    blockers: DagWorkflowReadinessBlocker[];
    warnings?: DagWorkflowReadinessWarning[];
    executionHash: string; plan: Array<{ nodeId: string; level: number; title: string }>;
    parallelGroups: string[][];
    inputs: Array<{
      nodeId: string; title: string; prompt: string; characters: number; truncated: boolean; overflowed: boolean;
    }>;
  }> {
    return this.request(`/orchestration/dags/preview`, {
      method: "POST", body: JSON.stringify({ workflow, prompt, ...(sessionId ? { sessionId } : {}) }),
    });
  }

  /** 本地规则初筛。B 模式只返回待确认候选；唯一 C 模式会由服务端启动或入队。 */
  public checkDagTrigger(sessionId: string, messageId: string, text: string): Promise<{
    action: "none" | "confirm" | "started" | "already_claimed" | "in_progress";
    run?: DagWorkflowRun;
    candidates: Array<{ graphId: string; revision: number; name: string; mode: string; reason: string }>;
  }> {
    return this.request('/orchestration/dags/trigger', {
      method: 'POST', body: JSON.stringify({ sessionId, messageId, text }),
    });
  }

  public confirmDagTrigger(sessionId: string, messageId: string, text: string, graphId: string, revision: number) {
    return this.request<{
      action: "started" | "already_claimed" | "in_progress";
      run?: DagWorkflowRun;
    }>('/orchestration/dags/trigger', {
      method: 'POST', body: JSON.stringify({ sessionId, messageId, text, confirmedGraphId: graphId, confirmedRevision: revision }),
    });
  }

  public listDagRoles(): Promise<DagRolePreset[]> {
    return this.request<DagRolePreset[]>("/orchestration/roles");
  }

  public saveDagRole(input: Omit<DagRolePreset, 'revision' | 'origin'>): Promise<DagRolePreset> {
    return this.request<DagRolePreset>(`/orchestration/roles/${encodeURIComponent(input.roleId)}`, {
      method: 'PUT', body: JSON.stringify(input),
    });
  }

  public deleteDagRole(roleId: string): Promise<{ deleted: true }> {
    return this.request(`/orchestration/roles/${encodeURIComponent(roleId)}`, { method: 'DELETE' });
  }

  public resetDagRole(roleId: string): Promise<DagRolePreset> {
    return this.request<DagRolePreset>(`/orchestration/roles/${encodeURIComponent(roleId)}/reset`, { method: 'POST' });
  }

  public listDagModules(): Promise<DagModule[]> {
    return this.request<DagModule[]>("/orchestration/modules");
  }

  public saveDagModule(input: Omit<DagModule, 'revision' | 'origin'>): Promise<DagModule> {
    return this.request<DagModule>(`/orchestration/modules/${encodeURIComponent(input.moduleId)}`, {
      method: 'PUT', body: JSON.stringify(input),
    });
  }

  public deleteDagModule(moduleId: string): Promise<{ deleted: true }> {
    return this.request(`/orchestration/modules/${encodeURIComponent(moduleId)}`, { method: 'DELETE' });
  }

  public startDagWorkflow(sessionId: string, input: StartDagWorkflowInput): Promise<DagWorkflowRun> {
    return this.request<DagWorkflowRun>(`/sessions/${encodeURIComponent(sessionId)}/dags`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  public queueDagWorkflow(sessionId: string, input: StartDagWorkflowInput): Promise<MessageQueue & { dagRunId: string }> {
    return this.request<MessageQueue & { dagRunId: string }>(`/sessions/${encodeURIComponent(sessionId)}/queue/dags`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  public listDagRuns(sessionId?: string): Promise<DagWorkflowRun[]> {
    return this.request<DagWorkflowRun[]>(sessionId
      ? `/sessions/${encodeURIComponent(sessionId)}/dags`
      : '/dag-runs');
  }

  public getDagRecovery(runId: string): Promise<{
    runId: string; status: DagWorkflowRun["status"];
    nodes: Array<{
      nodeId: string; title: string; access: DagWorkflowRun["workflow"]["nodes"][number]["access"];
      status: string; action: "review_approval" | "explicit_retry"; canResume: boolean; reason: string;
      evidence: { inputDigest?: string; taskStatus?: string; hasWorktree: boolean; merged: boolean; lastOutput?: string };
    }>;
  }> {
    return this.request(`/dag-runs/${encodeURIComponent(runId)}/recovery`);
  }

  public getDagEvidence(runId: string): Promise<{
    runId: string; revision: number; truncated: boolean;
    nodes: Array<{
      nodeId: string; title: string;
      attempts: Array<{
        attemptId: string; number: number; status: string; taskStatus: string;
        files: Array<{
          path: string; isNew: boolean; isDeleted: boolean; additions: number; deletions: number;
          diffText: string; diffTruncated: boolean;
        }>;
      }>;
    }>;
  }> {
    return this.request(`/dag-runs/${encodeURIComponent(runId)}/evidence`);
  }

  public decideDagNode(runId: string, input: DagDecisionInput): Promise<DagWorkflowRun> {
    return this.request<DagWorkflowRun>(`/dag-runs/${encodeURIComponent(runId)}/decision`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  public retryDagNode(
    runId: string,
    nodeId: string,
    expectedRevision: number,
    optionsOrFeedback?: string | {
      feedback?: string;
      harnessId?: string;
      modelId?: string;
      modelSource?: "inherit" | "native" | "creaone";
      sharedConnectionId?: string;
      reasoning?: "auto" | "low" | "medium" | "high";
      confirmRouteChange?: boolean;
    },
  ): Promise<DagWorkflowRun> {
    const body = typeof optionsOrFeedback === "string"
      ? { nodeId, expectedRevision, ...(optionsOrFeedback ? { feedback: optionsOrFeedback } : {}) }
      : {
        nodeId,
        expectedRevision,
        ...(optionsOrFeedback?.feedback ? { feedback: optionsOrFeedback.feedback } : {}),
        ...(optionsOrFeedback?.harnessId ? { harnessId: optionsOrFeedback.harnessId } : {}),
        ...(optionsOrFeedback?.modelId !== undefined ? { modelId: optionsOrFeedback.modelId } : {}),
        ...(optionsOrFeedback?.modelSource ? { modelSource: optionsOrFeedback.modelSource } : {}),
        ...(optionsOrFeedback?.sharedConnectionId !== undefined
          ? { sharedConnectionId: optionsOrFeedback.sharedConnectionId }
          : {}),
        ...(optionsOrFeedback?.reasoning ? { reasoning: optionsOrFeedback.reasoning } : {}),
        ...(optionsOrFeedback?.confirmRouteChange ? { confirmRouteChange: true } : {}),
      };
    return this.request<DagWorkflowRun>(`/dag-runs/${encodeURIComponent(runId)}/retry`, {
      method: 'POST', body: JSON.stringify(body),
    });
  }

  public abortDagRun(runId: string): Promise<DagWorkflowRun> {
    return this.request<DagWorkflowRun>(`/dag-runs/${encodeURIComponent(runId)}/abort`, {
      method: 'POST', body: JSON.stringify({}),
    });
  }

  /** 获取当前全局多 Agent 编排配置 */
  public getOrchestrationProfile(): Promise<OrchestrationProfile> {
    return this.request<OrchestrationProfile>("/orchestration/profile");
  }

  /** 局部或全量更新全局多 Agent 编排配置 */
  public patchOrchestrationProfile(input: OrchestrationProfilePatch): Promise<OrchestrationProfile> {
    return this.request<OrchestrationProfile>("/orchestration/profile", {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  /** 启动流水线前预检所涉角色引擎的可用性与认证状态 */
  public preflightOrchestration(
    input: OrchestrationPreflightInput = {}
  ): Promise<OrchestrationPreflightResult> {
    return this.request<OrchestrationPreflightResult>("/orchestration/preflight", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /** 在指定会话启动闭环编排流水线 */
  public startWorkflow(sessionId: string, input: StartWorkflowInput): Promise<WorkflowRun> {
    return this.request<WorkflowRun>(`/sessions/${encodeURIComponent(sessionId)}/workflows`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /** 单独重跑某次运行的某个阶段（可就地覆盖引擎/模型/思考等级）；运行保持原有终态，重跑自身的失败原因在 retryError */
  public retryWorkflowStage(runId: string, role: string, input: WorkflowRetryStageInput): Promise<WorkflowRetryStageResult> {
    return this.request<WorkflowRetryStageResult>(`/workflows/${encodeURIComponent(runId)}/stages/${encodeURIComponent(role)}/retry`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /** 从当前进度继续流水线（重跑审测→返工→交付）；extraRounds>0 时先提高审测轮次上限 */
  public continueWorkflow(runId: string, extraRounds = 0): Promise<WorkflowRun> {
    return this.request<WorkflowRun>(`/workflows/${encodeURIComponent(runId)}/continue`, {
      method: "POST",
      body: JSON.stringify(extraRounds > 0 ? { extraRounds } : {})
    });
  }

  /** 恢复运行时退出中断的流水线，核对已落盘阶段后从中断处继续 */
  public recoverWorkflow(runId: string): Promise<WorkflowRun> {
    return this.request<WorkflowRun>(`/workflows/${encodeURIComponent(runId)}/recover`, {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  /** 获取指定会话的全部闭环编排流水线记录（按创建时间倒序） */
  public listSessionWorkflows(sessionId: string, signal?: AbortSignal): Promise<WorkflowRun[]> {
    return this.request<WorkflowRun[]>(`/sessions/${encodeURIComponent(sessionId)}/workflows`, { signal });
  }

  /** 对处于 awaiting_approval 状态的流水线执行审批放行、打回重规划或取消 */
  public approveWorkflow(runId: string, input: ApproveWorkflowInput): Promise<WorkflowRun> {
    return this.request<WorkflowRun>(`/workflows/${encodeURIComponent(runId)}/approve`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /** 中止活跃流水线并清理在途子任务与临时 Worktree */
  public abortWorkflow(runId: string): Promise<AbortWorkflowResult> {
    return this.request<AbortWorkflowResult>(`/workflows/${encodeURIComponent(runId)}/abort`, {
      method: "POST",
      body: JSON.stringify({})
    });
  }

  /** 导出流水线规格书、各轮审测与终审报告 Markdown */
  public exportWorkflowMarkdown(runId: string): Promise<ExportWorkflowResult> {
    return this.request<ExportWorkflowResult>(`/workflows/${encodeURIComponent(runId)}/export`);
  }

  /* -------------------- 可视化编排图文档管理 -------------------- */

  /** 获取当前激活图 ID 与全部编排图列表 */
  public listWorkflowGraphs(): Promise<WorkflowGraphsState> {
    return this.request<WorkflowGraphsState>("/orchestration/graphs");
  }

  /** 基于现有图或自定义节点/边创建新编排图副本 */
  public createWorkflowGraph(input: CreateWorkflowGraphInput): Promise<WorkflowGraphRecord> {
    return this.request<WorkflowGraphRecord>("/orchestration/graphs", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /** 更新编排图坐标、节点配置、连线或元数据 */
  public updateWorkflowGraph(
    graphId: string,
    input: UpdateWorkflowGraphInput
  ): Promise<WorkflowGraphRecord> {
    return this.request<WorkflowGraphRecord>(`/orchestration/graphs/${encodeURIComponent(graphId)}`, {
      method: "PATCH",
      body: JSON.stringify(input)
    });
  }

  /** 激活指定编排图并同步全局编排规则 */
  public activateWorkflowGraph(graphId: string): Promise<ActivateWorkflowGraphResult> {
    return this.request<ActivateWorkflowGraphResult>(
      `/orchestration/graphs/${encodeURIComponent(graphId)}/activate`,
      {
        method: "POST",
        body: JSON.stringify({})
      }
    );
  }

  /** 重置内置编排图为默认 7 节点 10 边拓扑 */
  public resetWorkflowGraph(graphId: string): Promise<WorkflowGraphRecord> {
    return this.request<WorkflowGraphRecord>(
      `/orchestration/graphs/${encodeURIComponent(graphId)}/reset`,
      {
        method: "POST",
        body: JSON.stringify({})
      }
    );
  }

  /** 删除自定义编排图副本 */
  public deleteWorkflowGraph(graphId: string): Promise<DeleteWorkflowGraphResult> {
    return this.request<DeleteWorkflowGraphResult>(
      `/orchestration/graphs/${encodeURIComponent(graphId)}`,
      {
        method: "DELETE"
      }
    );
  }

  /* -------------------- 接口 7：会话 SSE 实时事件流 -------------------- */
  public subscribeSessionStream(
    sessionId: string | null,
    handlers: {
      onOpen?: () => void;
      onReconnect?: (attempt: number) => void;
      /**
       * 非增量事件（text_delta、reasoning_delta 以外）派发前调用，含 heartbeat。
       * 订阅方若把增量攒起来延后应用，可在这里先应用掉，保证回合结束等事件看到完整内容。
       */
      beforeEvent?: (eventName: keyof StreamEvents) => void;
      onQueueChanged?: (p: StreamEvents["queue_changed"]) => void;
      /** 轮次能力或未决操作有变化：只带标识与版本，界面据此重新查询。 */
      onTurnInputCapabilitiesChanged?: (p: StreamEvents["turn_input_capabilities_changed"]) => void;
      onTurnInputChanged?: (p: StreamEvents["turn_input_changed"]) => void;
      onUserMessage?: (p: SseUserMessagePayload) => void;
      onSkillUnavailable?: (p: StreamEvents["skill_unavailable"]) => void;
      onSkillsLoaded?: (p: StreamEvents["skills_loaded"]) => void;
      onTurnInstruction?: (p: StreamEvents["turn_instruction"]) => void;
      onTurnStarted?: (p: SseTurnStartedPayload) => void;
      onHarnessSwitched?: (p: HarnessSwitchedPayload) => void;
      onHarnessHandoffResult?: (p: HarnessHandoffResultPayload) => void;
      onHarnessResumeFallback?: (p: HarnessResumeFallbackPayload) => void;
      onCheckpointCreated?: (p: CheckpointCreatedPayload) => void;
      onTextDelta?: (p: SseTextDeltaPayload) => void;
      onReasoningDelta?: (p: SseReasoningDeltaPayload) => void;
      onToolCall?: (p: SseToolCallPayload) => void;
      onToolResult?: (p: SseToolResultPayload) => void;
      onApprovalRequired?: (p: SseApprovalRequiredPayload) => void;
      onApprovalResolved?: (p: SseApprovalResolvedPayload) => void;
      onSnapshotCreated?: (p: SseSnapshotCreatedPayload) => void;
      onSessionTitleUpdated?: (p: SseSessionTitleUpdatedPayload) => void;
      onBotScheduleResult?: (p: StreamEvents["bot_schedule_result"]) => void;
      onMcpServersUpdated?: () => void;
      onHarnessesUpdated?: (p: StreamEvents["harnesses_updated"]) => void;
      onProjectControlUpdated?: (p: StreamEvents["project_control_updated"]) => void;
      onAssistantUpdated?: (p: StreamEvents["assistant_updated"]) => void;
      onAssistantMessage?: (p: StreamEvents["assistant_message"]) => void;
      onTurnCompleted?: (p: SseTurnCompletedPayload) => void;
      onTurnError?: (p: SseTurnErrorPayload) => void;
      onHeartbeat?: (p: SseHeartbeatPayload) => void;
      onTaskUsage?: (p: TaskUsage) => void;
      onTurnMetrics?: (p: SseTurnMetricsPayload) => void;
      onSessionCompacted?: (p: SseSessionCompactedPayload) => void;
      onContextStatus?: (p: SseContextStatusPayload) => void;
      onArtifactPreview?: (p: SseArtifactPreviewPayload) => void;
      onSubagentStarted?: (p: SseSubagentStartedPayload) => void;
      onSubagentCompleted?: (p: SseSubagentCompletedPayload) => void;
      onBrowserStateUpdated?: (p: SseBrowserStateUpdatedPayload) => void;
      onBrowserHandoffRequired?: (p: SseBrowserHandoffRequiredPayload) => void;
      onBrowserHandoffResolved?: (p: SseBrowserHandoffResolvedPayload) => void;
      onDesktopStateUpdated?: (p: SseDesktopStateUpdatedPayload) => void;
      onDesktopHandoffRequired?: (p: SseDesktopHandoffRequiredPayload) => void;
      onDesktopHandoffResolved?: (p: SseDesktopHandoffResolvedPayload) => void;
      onTaskDispatched?: (p: TaskDispatchedPayload) => void;
      onTaskProgress?: (p: TaskProgressPayload) => void;
      onTaskCompleted?: (p: TaskCompletedPayload) => void;
      onWorktreeReady?: (p: WorktreeReadyPayload) => void;
      onTaskMerged?: (p: TaskMergedPayload) => void;
      onTaskDiscarded?: (p: TaskDiscardedPayload) => void;
      onTaskDraftSubmitted?: (p: TaskDraftSubmittedPayload) => void;
      onTaskOutOfScope?: (p: TaskOutOfScopePayload) => void;
      onWorkflowUpdated?: (p: SseWorkflowUpdatedPayload) => void;
      onWorkflowDelta?: (p: SseWorkflowDeltaPayload) => void;
    }
  ): () => void {
    let closed = false;
    let controller: AbortController | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    let lastEventId = "";

    const parseJson = <P,>(raw: string): P | null => {
      try {
        return JSON.parse(raw) as P;
      } catch {
        return null;
      }
    };

    const bindings = new Map<string, (payload: unknown) => void>();
    const bind = <K extends keyof StreamEvents,>(eventName: K, cb?: (payload: StreamEvents[K]) => void) => {
      if (cb) bindings.set(eventName, payload => cb(payload as StreamEvents[K]));
    };
    bind("queue_changed", handlers.onQueueChanged);
    bind("turn_input_capabilities_changed", handlers.onTurnInputCapabilitiesChanged);
    bind("turn_input_changed", handlers.onTurnInputChanged);
    bind("user_message", handlers.onUserMessage);
    bind("skill_unavailable", handlers.onSkillUnavailable);
    bind("skills_loaded", handlers.onSkillsLoaded);
    bind("turn_instruction", handlers.onTurnInstruction);
    bind("turn_started", handlers.onTurnStarted);
    bind("harness_switched", handlers.onHarnessSwitched);
    bind("harness_handoff_result", handlers.onHarnessHandoffResult);
    bind("harness_resume_fallback", handlers.onHarnessResumeFallback);
    bind("checkpoint_created", handlers.onCheckpointCreated);
    bind("text_delta", handlers.onTextDelta);
    bind("reasoning_delta", handlers.onReasoningDelta);
    bind("tool_call", handlers.onToolCall);
    bind("tool_result", handlers.onToolResult);
    bind("approval_required", handlers.onApprovalRequired);
    bind("approval_resolved", handlers.onApprovalResolved);
    bind("snapshot_created", handlers.onSnapshotCreated);
    bind("session_title_updated", handlers.onSessionTitleUpdated);
    bind("bot_schedule_result", handlers.onBotScheduleResult);
    bind("mcp_servers_updated", handlers.onMcpServersUpdated);
    bind("harnesses_updated", handlers.onHarnessesUpdated);
    bind("project_control_updated", handlers.onProjectControlUpdated);
    bind("assistant_updated", handlers.onAssistantUpdated);
    bind("assistant_message", handlers.onAssistantMessage);
    bind("turn_completed", handlers.onTurnCompleted);
    bind("turn_error", handlers.onTurnError);
    bind("task_usage", handlers.onTaskUsage);
    bind("turn_metrics", handlers.onTurnMetrics);
    bind("session_compacted", handlers.onSessionCompacted);
    bind("context_status", handlers.onContextStatus);
    bind("artifact_preview", handlers.onArtifactPreview);
    bind("subagent_started", handlers.onSubagentStarted);
    bind("subagent_completed", handlers.onSubagentCompleted);
    bind("browser_state_updated", handlers.onBrowserStateUpdated);
    bind("browser_handoff_required", handlers.onBrowserHandoffRequired);
    bind("browser_handoff_resolved", handlers.onBrowserHandoffResolved);
    bind("desktop_state_updated", handlers.onDesktopStateUpdated);
    bind("desktop_handoff_required", handlers.onDesktopHandoffRequired);
    bind("desktop_handoff_resolved", handlers.onDesktopHandoffResolved);
    bind("task_dispatched", handlers.onTaskDispatched);
    bind("task_progress", handlers.onTaskProgress);
    bind("task_completed", handlers.onTaskCompleted);
    bind("worktree_ready", handlers.onWorktreeReady);
    bind("task_merged", handlers.onTaskMerged);
    bind("task_discarded", handlers.onTaskDiscarded);
    bind("task_draft_submitted", handlers.onTaskDraftSubmitted);
    bind("task_out_of_scope", handlers.onTaskOutOfScope);
    bind("workflow_updated", handlers.onWorkflowUpdated);
    bind("workflow_delta", handlers.onWorkflowDelta);

    const consume = (eventName: string, raw: string, id: string | undefined) => {
      if (closed) return;
      if (eventName === "heartbeat") {
        const payload = parseJson<SseHeartbeatPayload>(raw);
        if (!payload) return;
        if (id !== undefined || payload.replayGap) lastEventId = id ?? "";
        handlers.beforeEvent?.("heartbeat");
        handlers.onHeartbeat?.(payload);
        return;
      }
      const key = eventName as keyof StreamEvents;
      const data = parseJson<unknown>(raw);
      if (!data) return;
      if (id) {
        if (lastEventId && Number(id) <= Number(lastEventId)) return;
        lastEventId = id;
      }
      const callback = bindings.get(eventName);
      if (!callback) return;
      if (!INCREMENTAL_STREAM_EVENTS.has(key)) handlers.beforeEvent?.(key);
      callback(data);
    };

    const scheduleReconnect = (failed: AbortController) => {
      if (closed || controller !== failed) return;
      controller = null;
      attempt += 1;
      handlers.onReconnect?.(attempt);
      const delayMs = Math.min(1000 * Math.pow(1.6, attempt - 1), 10000);
      reconnectTimer = window.setTimeout(connect, delayMs);
    };

    const connect = () => {
      reconnectTimer = null;
      if (closed || !this.config.baseUrl) return;
      const query = new URLSearchParams();
      query.set("view", "compact");
      if (lastEventId) query.set("after", lastEventId);
      const streamUrl = sessionId === null ? `${this.config.baseUrl}/mcp/stream` : `${this.config.baseUrl}/sessions/${encodeURIComponent(sessionId)}/stream`;
      const current = new AbortController();
      controller = current;
      const headers = new Headers({ Accept: "text/event-stream" });
      if (this.config.token) headers.set("Authorization", `Bearer ${this.config.token}`);
      if (lastEventId) headers.set("Last-Event-ID", lastEventId);
      void (async () => {
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let watchdog: number | null = null;
        const resetWatchdog = () => {
          if (watchdog !== null) window.clearTimeout(watchdog);
          // 服务端每 15s 发送心跳，45s 无任何数据视为半开挂起并主动中止重连。
          watchdog = window.setTimeout(() => {
            if (!closed && controller === current) current.abort();
          }, 45_000);
        };
        try {
          const response = await fetch(query.size ? `${streamUrl}?${query}` : streamUrl,
            { headers, cache: "no-store", signal: current.signal });
          if (!response.ok || !response.body) throw new Error(`流连接失败（HTTP ${response.status}）`);
          if (closed || controller !== current) return;
          attempt = 0;
          handlers.onOpen?.();
          reader = response.body.getReader();
          const decoder = new TextDecoder();
          const parser = new SseFrameParser();
          resetWatchdog();
          while (!closed && controller === current) {
            const { value, done } = await reader.read();
            if (done) break;
            resetWatchdog();
            for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
              consume(frame.event, frame.data, frame.id);
            }
          }
          for (const frame of parser.push(decoder.decode())) {
            consume(frame.event, frame.data, frame.id);
          }
          if (!closed && controller === current) throw new Error("事件流已结束");
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError" && (closed || controller !== current)) return;
          scheduleReconnect(current);
        } finally {
          if (watchdog !== null) window.clearTimeout(watchdog);
          if (reader) void reader.cancel().catch(() => {});
        }
      })();
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      controller?.abort();
      controller = null;
    };
  }
}

export const apiClient = new CreaOneApiClient();
