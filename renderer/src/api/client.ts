/**
 * CreaOne 本地 Runtime HTTP 与 SSE 通信客户端
 * 统一处理鉴权请求头注入、标准错误码解包、Preload 配置读取及浏览器开发态回退
 */

import type {
  AbortSessionResult,
  ApiResponse,
  CompactSessionInput,
  CompactSessionResult,
  CreateMemoryInput,
  CreateSessionInput,
  CreateWorkspaceInput,
  DiscoverModelsInput,
  DiscoverModelsResult,
  ExtensionPlugin,
  ExtensionSkill,
  ExtensionsData,
  FileSnapshot,
  HealthData,
  MagpieStatusData,
  McpServer,
  MemoryItem,
  ModelProvider,
  ResolveApprovalInput,
  ResolveApprovalResult,
  RevertSnapshotResult,
  RuntimeConfig,
  ScanSkillsResult,
  SendMessageInput,
  SendMessageResult,
  Session,
  SessionEventRecord,
  SseApprovalRequiredPayload,
  SseApprovalResolvedPayload,
  SseHeartbeatPayload,
  SseReasoningDeltaPayload,
  SseSessionCompactedPayload,
  SseSessionTitleUpdatedPayload,
  SseSnapshotCreatedPayload,
  SseTextDeltaPayload,
  SseToolCallPayload,
  SseToolResultPayload,
  SseTurnCompletedPayload,
  SseTurnErrorPayload,
  SseTurnMetricsPayload,
  SseTurnStartedPayload,
  SyncMagpieInput,
  TestMcpServerResult,
  TestModelResult,
  UpdateSessionInput,
  UpdateSkillStateInput,
  UpsertMcpServerInput,
  UpsertModelProviderInput,
  UpsertSkillInput,
  Workspace
} from "../types/contract";

const DEV_STORAGE_KEY = "creaone.devRuntimeConfig";

/** 统一接口异常类，透传契约定义业务错误码（如 40901 冲突） */
export class ApiError extends Error {
  public readonly code: number;
  public readonly status: number;

  constructor(code: number, message: string, status = 500) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

/** 规范化 Base URL，确保拼接路径始终指向 /api/v1 */
function normalizeApiBase(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith("/api/v1")) return trimmed;
  return `${trimmed}/api/v1`;
}

/** 读取已保存的浏览器开发调试连接配置 */
export function getSavedDevRuntimeConfig(): RuntimeConfig | null {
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

/** 保存或清除浏览器开发调试连接配置 */
export function saveDevRuntimeConfig(config: RuntimeConfig | null): void {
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

  /** 发起 REST 请求并校验契约响应包装 */
  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.config.baseUrl) {
      throw new ApiError(50001, "本地 Runtime 地址尚未配置", 0);
    }

    const headers = new Headers(init.headers);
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
      const msg = err instanceof Error ? err.message : "网络请求失败";
      throw new ApiError(50001, `无法连接到本地 Runtime（${msg}）`, 0);
    }

    let payload: ApiResponse<T> | null = null;
    try {
      payload = (await response.json()) as ApiResponse<T>;
    } catch {
      throw new ApiError(50001, `服务端返回了非 JSON 响应（HTTP ${response.status}）`, response.status);
    }

    if (!response.ok || !payload || payload.code !== 0) {
      const code = payload?.code ?? (response.status === 409 ? 40901 : 50001);
      const message = payload?.message || `请求失败（HTTP ${response.status}）`;
      throw new ApiError(code, message, response.status);
    }

    return payload.data;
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

  public deleteWorkspace(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/workspaces/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  /* -------------------- 接口 3：会话管理与 FTS5 搜索 -------------------- */
  public listSessions(params?: { workspaceId?: string; q?: string }): Promise<Session[]> {
    const query = new URLSearchParams();
    if (params?.workspaceId) query.set("workspaceId", params.workspaceId);
    if (params?.q) query.set("q", params.q);
    const qs = query.toString();
    return this.request<Session[]>(`/sessions${qs ? `?${qs}` : ""}`);
  }

  public createSession(input: CreateSessionInput): Promise<Session> {
    return this.request<Session>("/sessions", {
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
  public listSessionEvents(sessionId: string): Promise<SessionEventRecord[]> {
    return this.request<SessionEventRecord[]>(`/sessions/${encodeURIComponent(sessionId)}/events`);
  }

  /* -------------------- 接口 5 & 6：发送消息与中断 -------------------- */
  public sendMessage(sessionId: string, input: SendMessageInput): Promise<SendMessageResult> {
    return this.request<SendMessageResult>(`/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public abortSession(sessionId: string): Promise<AbortSessionResult> {
    return this.request<AbortSessionResult>(`/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: "POST"
    });
  }

  /* -------------------- 接口 8：风险审批 -------------------- */
  public resolveApproval(approvalId: string, input: ResolveApprovalInput): Promise<ResolveApprovalResult> {
    return this.request<ResolveApprovalResult>(`/approvals/${encodeURIComponent(approvalId)}/resolve`, {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  /* -------------------- 接口 9：代码快照与撤销 -------------------- */
  public listSnapshots(sessionId: string): Promise<FileSnapshot[]> {
    return this.request<FileSnapshot[]>(`/sessions/${encodeURIComponent(sessionId)}/snapshots`);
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

  /* -------------------- 接口 10：模型配置 -------------------- */
  public listModels(): Promise<ModelProvider[]> {
    return this.request<ModelProvider[]>("/models");
  }

  public upsertModel(input: UpsertModelProviderInput): Promise<ModelProvider> {
    return this.request<ModelProvider>("/models", {
      method: "POST",
      body: JSON.stringify(input)
    });
  }

  public deleteModel(id: string): Promise<{ deleted: boolean }> {
    return this.request<{ deleted: boolean }>(`/models/${encodeURIComponent(id)}`, {
      method: "DELETE"
    });
  }

  public testModel(id: string, modelId?: string): Promise<TestModelResult> {
    return this.request<TestModelResult>(`/models/${encodeURIComponent(id)}/test`, {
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

  /* -------------------- 接口 12：两级记忆 -------------------- */
  public listMemories(workspaceId?: string): Promise<MemoryItem[]> {
    const qs = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    return this.request<MemoryItem[]>(`/memories${qs}`);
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

  /* -------------------- 接口 14：Magpie 本地模型路由 -------------------- */
  public getMagpieStatus(): Promise<MagpieStatusData> {
    return this.request<MagpieStatusData>("/magpie/status");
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

  /* -------------------- 接口 7：会话 SSE 实时事件流 -------------------- */
  public subscribeSessionStream(
    sessionId: string,
    handlers: {
      onOpen?: () => void;
      onReconnect?: (attempt: number) => void;
      onTurnStarted?: (p: SseTurnStartedPayload) => void;
      onTextDelta?: (p: SseTextDeltaPayload) => void;
      onReasoningDelta?: (p: SseReasoningDeltaPayload) => void;
      onToolCall?: (p: SseToolCallPayload) => void;
      onToolResult?: (p: SseToolResultPayload) => void;
      onApprovalRequired?: (p: SseApprovalRequiredPayload) => void;
      onApprovalResolved?: (p: SseApprovalResolvedPayload) => void;
      onSnapshotCreated?: (p: SseSnapshotCreatedPayload) => void;
      onSessionTitleUpdated?: (p: SseSessionTitleUpdatedPayload) => void;
      onTurnCompleted?: (p: SseTurnCompletedPayload) => void;
      onTurnError?: (p: SseTurnErrorPayload) => void;
      onHeartbeat?: (p: SseHeartbeatPayload) => void;
      onTurnMetrics?: (p: SseTurnMetricsPayload) => void;
      onSessionCompacted?: (p: SseSessionCompactedPayload) => void;
    }
  ): () => void {
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const parseJson = <P,>(raw: string): P | null => {
      try {
        return JSON.parse(raw) as P;
      } catch {
        return null;
      }
    };

    const connect = () => {
      if (closed || !this.config.baseUrl) return;
      const tokenParam = this.config.token ? `?token=${encodeURIComponent(this.config.token)}` : "";
      const streamUrl = `${this.config.baseUrl}/sessions/${encodeURIComponent(sessionId)}/stream${tokenParam}`;
      const es = new EventSource(streamUrl);
      source = es;

      es.onopen = () => {
        attempt = 0;
        handlers.onOpen?.();
      };

      const bind = <P,>(eventName: string, cb?: (payload: P) => void) => {
        if (!cb) return;
        es.addEventListener(eventName, (ev) => {
          const data = parseJson<P>((ev as MessageEvent).data);
          if (data) cb(data);
        });
      };

      bind<SseTurnStartedPayload>("turn_started", handlers.onTurnStarted);
      bind<SseTextDeltaPayload>("text_delta", handlers.onTextDelta);
      bind<SseReasoningDeltaPayload>("reasoning_delta", handlers.onReasoningDelta);
      bind<SseToolCallPayload>("tool_call", handlers.onToolCall);
      bind<SseToolResultPayload>("tool_result", handlers.onToolResult);
      bind<SseApprovalRequiredPayload>("approval_required", handlers.onApprovalRequired);
      bind<SseApprovalResolvedPayload>("approval_resolved", handlers.onApprovalResolved);
      bind<SseSnapshotCreatedPayload>("snapshot_created", handlers.onSnapshotCreated);
      bind<SseSessionTitleUpdatedPayload>("session_title_updated", handlers.onSessionTitleUpdated);
      bind<SseTurnCompletedPayload>("turn_completed", handlers.onTurnCompleted);
      bind<SseTurnErrorPayload>("turn_error", handlers.onTurnError);
      bind<SseHeartbeatPayload>("heartbeat", handlers.onHeartbeat);
      bind<SseTurnMetricsPayload>("turn_metrics", handlers.onTurnMetrics);
      bind<SseSessionCompactedPayload>("session_compacted", handlers.onSessionCompacted);

      es.onerror = () => {
        es.close();
        if (closed) return;
        attempt += 1;
        handlers.onReconnect?.(attempt);
        const delayMs = Math.min(1000 * Math.pow(1.6, attempt - 1), 10000);
        reconnectTimer = window.setTimeout(connect, delayMs);
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      source?.close();
    };
  }
}

export const apiClient = new CreaOneApiClient();
