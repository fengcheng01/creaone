import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, isAbsolute, join } from 'node:path';
import { allowOrigin, badRequest, parseByteRange, send, serveDeliverableVideo, validToken } from './http-helpers.ts';
import { handleActivityWorkspaceRoutes } from './routes/activity-workspace-routes.ts';
import { handleStorageRoutes, handleSystemRoutes } from './routes/app-routes.ts';
import { handleExtensionsRoutes } from './routes/extensions-routes.ts';
import { handleIdeaRoutes } from './routes/idea-routes.ts';
import { handleHarnessesRoutes } from './routes/harnesses-routes.ts';
import { handleModelsRoutes } from './routes/models-routes.ts';
import { handleComposerRoutes } from './routes/composer-routes.ts';
import { handleComputerUseRoutes } from './routes/computer-use-routes.ts';
import { DesktopControlManager } from '../integrations/computer-use/manager.ts';
import { handleOrchestrationRoutes } from './routes/orchestration-routes.ts';
import { handleSessionsRoutes } from './routes/sessions-routes.ts';
import { handleProjectControlRoutes } from './routes/project-control-routes.ts';
import { handlePersonalAssistantRoutes } from './routes/personal-assistant-routes.ts';
import { RuntimeDiagnosticsStore } from './runtime-diagnostics.ts';
export { parseByteRange };
import { TaskResultTracker } from './activity-results.ts';
import { DagWorkflowEngine } from './workflow-dag-engine.ts';
import type { TaskResultSignal } from './activity-results.ts';
import { DeliverableError, isSessionReferencedExternalFile, resolveDeliverableWithJobs } from './deliverables.ts';
import { ExternalFileGrantStore } from './external-file-grants.ts';
import { isLoopbackHostHeader, listenLoopback } from '../platform/loopback.ts';
import { dataHome, fileInfo, isPortablePathSegment, resolveHostPath, sessionFileTarget, workspacePath } from '../platform/paths.ts';
import {
  maxAttachmentFileBytes, NATIVE_HARNESS, PERSONAL_WORKSPACE_ID, zipBytesLimit,
} from '../shared/contract.ts';
import { VERSION } from '../shared/contract.ts';
import type {
  ArtifactPreview, DeliverableContext, DesktopConfig, HostBridge, ModelContextWindowItem, PreviewResource, Publish, RuntimeConfig,
  Session, SessionStats, StreamEvents, UpdateCheckResult, VersionDiffCellChange, VersionDiffExportField, WorkbookFilterPortable,
} from '../shared/contract.ts';
import type { MultiCurrencyCostSummary } from '../../common/model-pricing.ts';
import { deliverableFileRevision, deliverableVideoMime } from '../../common/deliverable.ts';
import type { ComputerUseVisionStatus, VisionCapabilitySupport } from '../../common/computer-use.ts';
import { decodeWorkbookFilterBundle, encodeWorkbookFilterBundle } from '../../common/workbook-filters.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { pendingDagApprovalTargets, startDagWorkflowSchema, type DagWorkflowRun } from '../shared/workflow-dag.ts';
import type { DatabaseJob } from '../storage/database-jobs.ts';
import { DatabaseJobs, LARGE_PREVIEW_BYTES } from '../storage/database-jobs.ts';
import { DatabaseWriter } from '../storage/database-writer.ts';
import { Store } from '../storage/db.ts';
import type { StoredAcpHarness } from '../storage/db.ts';
import { GitCheckpoints } from '../storage/git-checkpoints.ts';
import { hash, replaceFile } from '../storage/file-state.ts';
import { Snapshots } from '../storage/snapshots.ts';
import { TurnInputOperations } from '../storage/turn-input-operations.ts';
import {
  recordVersionScheduleOutcome, versionSchedule, versionScheduleAttemptTiming,
} from '../storage/version-storage.ts';
import { recordStorageRetentionRun, storageRetentionPolicy } from '../storage/maintenance.ts';
import { McpManager } from '../tools/mcp-manager.ts';
import { PluginLoader } from '../tools/plugin-loader.ts';
import type { ProjectActionExecutor } from '../tools/project-actions.ts';
import { TaskUsageTracker } from './task-usage.ts';
import { MessageQueues } from './message-queue.ts';
import { GuidanceTracker, TurnInputCoordinator } from './turn-input.ts';
import { startLocalModelRelay } from './local-model-relay.ts';
import { PromptCacheDiagnosticsStore } from './prompt-cache-diagnostics.ts';
import { ContextDeliveryTracker } from './context-delivery.ts';
import { TaskBudgetLedger } from './task-budget.ts';
import { AgentLoop } from './agent-loop.ts';
import { AttachmentStore } from './attachments.ts';
import { BrowserManager } from './browser-manager.ts';
import { EventStreams } from './event-stream.ts';
import { ExternalSessions } from './external-sessions.ts';
import { AcpAdapter, createBuiltinAcpHarnesses } from './harnesses/acp-adapter.ts';
import { ClaudeCodeAdapter } from './harnesses/claude-code-adapter.ts';
import { PiAdapter } from './harnesses/pi-adapter.ts';
import { OmpAdapter } from './harnesses/omp-adapter.ts';
import { CodexAdapter } from './harnesses/codex-adapter.ts';
import { NativeAdapter } from './harnesses/native-adapter.ts';
import { HarnessRegistry } from './harnesses/registry.ts';
import { SessionRouter } from './harnesses/session-router.ts';
import type { HarnessAdapter } from './harnesses/types.ts';
import { IslandBridge } from './island-bridge.ts';
import { MagpieStatusMonitor } from './magpie.ts';
import { IdeaIntegration } from '../integrations/idea/integration.ts';
import { Models } from './models.ts';
import { ModelsDevCatalog } from './models-dev-catalog.ts';
import { ExchangeRateService } from './exchange-rate-service.ts';
import { OrchestratorEngine, summarizeToolAction } from './orchestrator.ts';
import { OrchestratorMcpServer } from './orchestrator-mcp.ts';
import { SessionHostTools } from './session-host-tools.ts';
import { AssistantToolController } from './assistant-tools.ts';
import { PersonalAssistantService } from './personal-assistant-service.ts';
import { FastshRuntime } from './fastsh.ts';
import { persistentPermissionGate } from './permission-gate.ts';
import { SessionTitleService } from './session-title.ts';
import { resolvePromptBudgetForBinding } from './prompt-budget.ts';
import { SharedModelRouter } from './shared-model-router.ts';
import { ProjectControlService } from './project-control.ts';
import { checkUpdate } from './updater.ts';
import type { UpdateFetcher } from './updater.ts';
import { WorkflowPipelineEngine } from './workflow-pipeline.ts';

const prefix = '/api/v1';
const maxPluginBodyBytes = Math.ceil(zipBytesLimit / 3) * 4 + 8192;
const maxAttachmentBodyBytes = Math.ceil(maxAttachmentFileBytes / 3) * 4 + 8192;

export interface RuntimeOptions {
  host: HostBridge;
  home?: string;
  port?: number;
  appPath?: string;
  version?: string;
  projectActionExecutor?: ProjectActionExecutor;
  externalHarnesses?: HarnessAdapter[];
  islandBridgePath?: string | null;
  /** 更新源取数实现：桌面宿主可注入遵循系统代理的实现，缺省时使用内置 fetch。 */
  updateFetch?: UpdateFetcher;
  /** 正式打包态强制要求客户端内置受信公钥并校验更新清单签名。 */
  requireUpdateSignature?: boolean;
  /** 可选显式注入的 Ed25519 更新验签公钥 PEM（仅测试或定制宿主使用）。 */
  updatePublicKeyPem?: string;
  onUpdateChecked?: (result: UpdateCheckResult | null) => void;
  onUpdateConfigChanged?: () => void;
  /** 可选个人助手时钟注入（缺省使用系统时钟，仅用于可控时间测试）。 */
  assistantNow?: () => Date;
  /** 可选自动记忆整理触发间隔毫秒数（缺省 6 小时）。 */
  memoryUpkeepIntervalMs?: number;
  /**
   * 可选注入的缓存服务。运行时接管生命周期，在正常关闭和任何启动失败路径调用 close()。
   * 生产调用方缺省时由运行时按真实 home 创建模型目录与参考汇率服务。
   */
  modelsDevCatalog?: ModelsDevCatalog;
  exchangeRateService?: ExchangeRateService;
}

/** 严格解析完整轮次守望检查输出的结构化 JSON 结论，无法解析则返回 null（严禁伪装结果）。 */
export function parseFullTurnWatchResult(rawText: string): { status: 'normal' | 'anomaly'; summary: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const candidates: string[] = [];
  const fenced = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)];
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    const inner = fenced[i]?.[1]?.trim();
    if (inner) candidates.push(inner);
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }
  const lastBraceStart = trimmed.lastIndexOf('{');
  const lastBraceEnd = trimmed.lastIndexOf('}');
  if (lastBraceStart >= 0 && lastBraceEnd > lastBraceStart) {
    candidates.push(trimmed.slice(lastBraceStart, lastBraceEnd + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        const status = parsed.status;
        const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
        if ((status === 'normal' || status === 'anomaly') && summary.length > 0) {
          return { status, summary };
        }
      }
    } catch {
      // 继续尝试下一个候选 JSON 片段。
    }
  }
  return null;
}

export interface Runtime {
  config: RuntimeConfig;
  /** 桌面宿主启动时据此注册全局唤起快捷键。 */
  desktopConfig(): DesktopConfig;
  updateCheckPreferences(): { enabled: boolean; lastCheckedAt: number | null };
  checkAppUpdate(feedUrl?: string): Promise<UpdateCheckResult>;
  /** 返回普通工具审批与自由流程人工确认的待审批 ID，供托盘隐藏期间去重提醒。 */
  pendingApprovalIds(): string[];
  /** 返回待审批的会话目标，供桌面通知点击后直达原审批或自由流程节点。 */
  pendingApprovalTargets(): Array<{
    approvalId: string;
    sessionId: string;
    dagRunId?: string;
    dagNodeId?: string;
  }>;
  /** 核对即将下载的更新包是否与最近一次已校验清单中的当前平台资产完全一致。 */
  verifyUpdateAsset(asset: { url: string; fileName: string; sha256?: string }): boolean;
  /** 任务状态或审批发生可观察变化时通知桌面宿主，不携带高频流式正文。 */
  subscribeActivity(listener: (change: ActivityChange) => void): () => void;
  saveVersionAs(sid: string, path: string, version: string, digest: string, destination: string): Promise<void>;
  saveDiffAs(sid: string, path: string, version: string, versionHash: string, currentHash: string,
    destination: string, base?: string, sheet?: string, query?: string, fields?: VersionDiffExportField[],
    kinds?: VersionDiffCellChange[]): Promise<{
      truncated: boolean; rows: number;
    }>;
  saveWorkbookFilters(destination: string, presets: unknown): Promise<{ count: number }>;
  readWorkbookFilters(source: string): Promise<WorkbookFilterPortable[]>;
  resolveStorageEntry(area: 'attachments' | 'exports', path: string): string;
  deliverable(sessionId: string, path: string, context?: DeliverableContext): ReturnType<typeof resolveDeliverableWithJobs>;
  authorizeExternalDeliverable(sessionId: string, expectedWorkspaceId: string, selectedPath: string, expectedPath?: string): ReturnType<typeof resolveDeliverableWithJobs>;
  revokeExternalDeliverable(sessionId: string, grantId: string): boolean;
  close(): Promise<void>;
}

export interface ActivityChange {
  approvalsChanged: boolean;
  taskResult?: TaskResultSignal;
}

/** 列出目录下的子目录名（不含链接）；目录不存在或无法读取时视为没有。 */
function subdirectories(path: string): string[] {
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch {
    return [];
  }
}

/** 启动仅绑定回环地址的运行时，并在关闭前中止模型、工具和 SSE。 */
const SESSION_RUNTIME_DIRS = ['snapshots', 'exports', 'version-content', 'pi-sessions', 'task-outputs'] as const;

interface RuntimeClosable {
  close(): Promise<void>;
}

interface RuntimeStartupState {
  early: RuntimeClosable[];
  caches: RuntimeClosable[];
  handled: boolean;
}

function closeRuntimeCacheServices(services: RuntimeClosable[]): Promise<void> {
  return Promise.allSettled(services.map(service => service.close())).then(() => undefined);
}

function closeRuntimeStartupResources(startup: RuntimeStartupState): Promise<void> {
  return closeRuntimeCacheServices([...startup.caches, ...startup.early.reverse()]);
}

/** 所有启动失败都由这一层统一回收已创建的缓存服务，内部提前抛错也不会遗留后台预热。 */
export async function startRuntime(options: RuntimeOptions): Promise<Runtime> {
  const startup: RuntimeStartupState = { early: [], caches: [], handled: false };
  try {
    return await startRuntimeInternal(options, startup);
  } catch (error) {
    if (!startup.handled) await closeRuntimeStartupResources(startup);
    throw error;
  }
}

async function startRuntimeInternal({
  host, home = dataHome(), port = 0, appPath = process.cwd(), version = VERSION, projectActionExecutor, islandBridgePath,
  updateFetch, requireUpdateSignature, updatePublicKeyPem, onUpdateChecked, onUpdateConfigChanged,
  externalHarnesses, assistantNow, memoryUpkeepIntervalMs, modelsDevCatalog: suppliedModelsDevCatalog,
  exchangeRateService: suppliedExchangeRateService,
}: RuntimeOptions, startup: RuntimeStartupState): Promise<Runtime> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  home = realpathSync.native(home);
  const store = new Store(home);
  startup.early.push({
    close: async () => { store.close(); },
  });
  externalHarnesses ??= [
    new ClaudeCodeAdapter(),
    new CodexAdapter(undefined, { idleTimeoutMs: 5 * 60_000, maxIdleConnections: 4 }),
    new PiAdapter(home),
    ...createBuiltinAcpHarnesses(home).filter(adapter => adapter.id !== 'omp'),
    new OmpAdapter(home, { protocol: () => (store.harnessConfig('omp') as { protocol?: 'auto' | 'rpc' | 'acp' } | undefined)?.protocol ?? 'auto' }),
  ];
  const modelRelay = await startLocalModelRelay();
  startup.early.push(modelRelay);
  const promptCacheDiagnostics = new PromptCacheDiagnosticsStore();
  const contextDelivery = new ContextDeliveryTracker(store);
  const modelsDevCatalog = suppliedModelsDevCatalog ?? new ModelsDevCatalog(home);
  const exchangeRates = suppliedExchangeRateService ?? new ExchangeRateService({ homeDir: home });
  startup.caches.push(modelsDevCatalog, exchangeRates);
  exchangeRates.warmUp();
  modelsDevCatalog.warmUp();
  const models = new Models(store, host, {}, { catalog: modelsDevCatalog });
  let registryRef: HarnessRegistry | undefined;
  const taskBudgetLedger = new TaskBudgetLedger({
    persistence: store,
    prefixStore: promptCacheDiagnostics,
    unifiedPricingResolver: ctx => models.resolvePricingForLedger(ctx),
    exchangeRateProvider: () => exchangeRates.getStatus(store.costDisplayConfig()).rates,
  });
  const sharedModels = new SharedModelRouter(store, host, modelRelay, models, {
    harnessVersion: id => registryRef?.cachedInfo(id)?.version,
    harnessNativeModels: id => registryRef?.cachedInfo(id)?.models?.map(model => model.id),
    budgetLedger: taskBudgetLedger,
    prefixDiagnostics: promptCacheDiagnostics,
  });
  models.setSharedUtilityResolver((connectionId, modelId) =>
    sharedModels.resolveUtilityTarget(connectionId, modelId));
  const jobs = new DatabaseJobs(home);
  const writer = new DatabaseWriter(home);
  const largePreviewCache = new Map<string, boolean>();
  function isLargePreview(sessionId: string, kind: 'args' | 'output' | 'diff' | 'table', id: string, query: string) {
    const params = new URLSearchParams(query);
    const key = JSON.stringify([sessionId, kind, id,
      kind === 'diff' ? [params.get('source'), params.get('path')] : null]);
    const cached = largePreviewCache.get(key);
    if (cached !== undefined) return cached;
    const bytes = store.artifactBytes(sessionId, kind, id, query);
    const large = bytes !== undefined && bytes >= LARGE_PREVIEW_BYTES;
    if (largePreviewCache.size >= 256) largePreviewCache.delete(largePreviewCache.keys().next().value!);
    largePreviewCache.set(key, large);
    return large;
  }
  let compacting = false;
  let mutations = 0;
  let storageCleanupPending = false;
  const attachments = new AttachmentStore(home);
  const previewTickets = new Map<string, { sessionId: string; resource: PreviewResource; expiresAt: number }>();
  const previewTicketTtlMs = 10 * 60_000;
  const externalFileGrants = new ExternalFileGrantStore(grantId => {
    for (const [token, ticket] of previewTickets) {
      if (ticket.resource.kind === 'external_deliverable' && ticket.resource.grantId === grantId) {
        previewTickets.delete(token);
      }
    }
  });
  const issuePreviewTicket = async (sessionId: string, resource: PreviewResource) => {
    const now = Date.now();
    for (const [token, ticket] of previewTickets) if (ticket.expiresAt <= now) previewTickets.delete(token);
    while (previewTickets.size >= 2_048) previewTickets.delete(previewTickets.keys().next().value!);
    if (resource.kind === 'attachment') {
      const meta = attachments.readMeta(sessionId, resource.attachmentId);
      if (meta.kind !== 'image') throw new ApiError(40001, '仅支持为图片附件签发预览票据');
    } else if (resource.kind === 'external_deliverable') {
      const file = externalFileGrants.resolveByGrantId(store, home, sessionId, resource.grantId);
      if (!deliverableVideoMime(file.target)) throw new ApiError(40001, '仅支持在应用内预览视频文件');
      if (resource.revision !== deliverableFileRevision(file.stat)) {
        throw new ApiError(40901, '视频文件已变动，请重新获取预览');
      }
    } else {
      const file = await resolveDeliverableWithJobs(store, home, sessionId, resource.path, jobs);
      if (!deliverableVideoMime(file.target)) throw new ApiError(40001, '仅支持在应用内预览视频文件');
      if (resource.revision !== deliverableFileRevision(file.stat)) {
        throw new ApiError(40901, '视频文件已变动，请重新获取预览');
      }
    }
    const token = randomBytes(24).toString('base64url');
    const expiresAt = now + previewTicketTtlMs;
    previewTickets.set(token, { sessionId, resource, expiresAt });
    return { url: prefix + '/previews/' + token, expiresAt: new Date(expiresAt).toISOString() };
  };
  const streams = new EventStreams();
  const activityListeners = new Set<(change: ActivityChange) => void>();
  const taskResults = new TaskResultTracker();
  const activityEvents = new Set<keyof StreamEvents>([
    'queue_changed', 'workflow_updated', 'dag_workflow_updated', 'task_dispatched', 'task_completed', 'task_merged', 'task_discarded',
    'turn_started', 'turn_completed', 'turn_error', 'turn_metrics', 'approval_required', 'approval_resolved',
    'snapshot_created', 'session_title_updated', 'harness_switched',
  ]);
  const dagPendingSignatures = new Map<string, string>();
  const approvalSignature = (ids: readonly string[]) => [...ids].sort().join('\u0000');
  const syncDagPendingSignature = (run: DagWorkflowRun) => {
    const next = approvalSignature(pendingDagApprovalTargets(run).map(target => target.approvalId));
    const previous = dagPendingSignatures.get(run.id) ?? '';
    if (next === previous) return false;
    if (next) dagPendingSignatures.set(run.id, next);
    else dagPendingSignatures.delete(run.id);
    return true;
  };
  const emitActivity = (approvalsChanged = false, taskResult?: TaskResultSignal) => {
    for (const listener of activityListeners) {
      try { listener({ approvalsChanged, ...(taskResult ? { taskResult } : {}) }); } catch { /* 宿主订阅失败不影响运行时事件 */ }
    }
  };
  let projectControl: ProjectControlService | undefined;
  let personalAssistant: PersonalAssistantService | undefined;
  const watchTurnWaiters = new Map<string, {
    text: string;
    resolve: (ev: { type: 'turn_completed' | 'turn_error' | 'aborted'; data: Record<string, unknown>; text: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  // 在 agent/pipeline/dag 完成初始化后挂载活跃轮次解析器，避免 TDZ。
  let resolveActiveTurnId: (sessionId: string) => string | undefined = () => undefined;
  const hasCostSummaryEntries = (summary?: MultiCurrencyCostSummary): boolean => Boolean(
    summary && (Object.keys(summary.byCurrency).length > 0 || summary.unknownRequests > 0 || summary.partialRequests > 0),
  );
  /** 统一解析会话费用投影对应的 turnId：显式事件 turnId > 当前活跃轮次 > 最近事件轮次。 */
  const resolveSessionCostTurnId = (sessionId: string, explicitTurnId?: string): string | undefined => {
    const explicit = typeof explicitTurnId === 'string' && explicitTurnId.trim() ? explicitTurnId.trim() : undefined;
    if (explicit) return explicit;
    const active = resolveActiveTurnId(sessionId);
    if (active) return active;
    const latest = store.latestEventTurnId(sessionId);
    return latest && latest.trim() ? latest.trim() : undefined;
  };
  /** 统一从 TaskBudgetLedger 为 stats 注入会话累计与本轮费用（按每笔请求冻结汇率快照换算，不改写原对象，无本轮数据时显式清除残留）。 */
  const attachSessionCostStats = (sessionId: string, stats: SessionStats, explicitTurnId?: string): SessionStats => {
    const turnId = resolveSessionCostTurnId(sessionId, explicitTurnId);
    const costConfig = store.costDisplayConfig();
    const rateStatus = exchangeRates.getStatus(costConfig);
    const costs = taskBudgetLedger.sessionCostSummary(sessionId, turnId, {
      targetCurrency: costConfig.displayCurrency,
      fallbackRates: rateStatus.rates,
    });
    const next: SessionStats = { ...stats };
    if (hasCostSummaryEntries(costs.sessionCostSummary)) {
      next.sessionCostSummary = costs.sessionCostSummary;
    } else {
      delete next.sessionCostSummary;
    }
    if (turnId && hasCostSummaryEntries(costs.turnCostSummary)) {
      next.turnCostSummary = costs.turnCostSummary;
    } else {
      delete next.turnCostSummary;
    }
    return next;
  };
  /** 为 HTTP 返回的会话对象注入统一的累计与本轮费用投影。 */
  const enrichSessionCost = (session: Session): Session => (
    session?.stats ? { ...session, stats: attachSessionCostStats(session.id, session.stats) } : session
  );
  const publishAll: Publish = (type, data, replayTurnId, eventId, createdAt) => {
    // 统一为所有携带 sessionId 与 stats 的实时事件注入单一 TaskBudgetLedger 的多币种费用汇总（避免终态事件抹掉本轮费用）。
    if (
      (type === 'turn_metrics' || type === 'turn_completed' || type === 'turn_error' || type === 'session_compacted')
      && data && typeof data === 'object'
    ) {
      const m = data as { sessionId?: string; turnId?: string; stats?: SessionStats };
      if (m.sessionId && m.stats) {
        data = {
          ...m,
          stats: attachSessionCostStats(m.sessionId, m.stats, m.turnId),
        } as typeof data;
      }
    }
    streams.publish(type, data, replayTurnId, eventId, createdAt);
    if (data && typeof data === 'object') {
      const record = data as Record<string, unknown>;
      const turnId = typeof record.turnId === 'string' ? record.turnId : '';
      const waiter = turnId ? watchTurnWaiters.get(turnId) : undefined;
      if (waiter) {
        if (type === 'text_delta' && typeof record.delta === 'string') {
          waiter.text += record.delta;
        } else if (type === 'turn_completed') {
          clearTimeout(waiter.timer);
          watchTurnWaiters.delete(turnId);
          waiter.resolve({ type: 'turn_completed', data: record, text: waiter.text });
        } else if (type === 'turn_error' && record.recoverable !== true) {
          clearTimeout(waiter.timer);
          watchTurnWaiters.delete(turnId);
          waiter.resolve({ type: 'turn_error', data: record, text: waiter.text });
        }
      }
    }
    let taskResult: TaskResultSignal | undefined;
    if (activityEvents.has(type) || (type === 'tool_result' && 'ok' in data && data.ok === false)) {
      const approvalsChanged = type === 'dag_workflow_updated'
        ? syncDagPendingSignature((data as StreamEvents['dag_workflow_updated']).run)
        : type === 'approval_required' || type === 'approval_resolved';
      taskResult = taskResults.accept(type, data);
      if (taskResult && projectControl) {
        const turnId = taskResult.key.startsWith('turn:') ? taskResult.key.slice(5) : undefined;
        const run = turnId ? projectControl.runForTurn(turnId) : undefined;
        if (run?.taskId) {
          taskResult = {
            ...taskResult,
            projectTaskId: run.taskId,
          };
        }
      }
      emitActivity(approvalsChanged, taskResult);
    }
    if (type === 'task_usage') {
      personalAssistant?.observeTaskUsage(data);
    }
    if (type === 'turn_completed' || type === 'turn_error' || type === 'task_dispatched' || type === 'task_completed') {
      projectControl?.observeEvent(type, data, { authoritative: true, taskResult });
    } else {
      projectControl?.observeEvent(type, data);
    }
  };
  const snapshots = new Snapshots(store, home);
  const checkpoints = new GitCheckpoints(store, home);
  const plugins = new PluginLoader(store, host, home, appPath);
  let mcp: McpManager;
  try {
    plugins.reload();
    mcp = new McpManager(store, host, { updated: () => streams.broadcastGlobal('mcp_servers_updated', { at: new Date().toISOString() }) });
  } catch (error) {
    await Promise.allSettled([modelRelay.close(), jobs.close()]);
    store.close();
    throw error;
  }
  const fastsh = new FastshRuntime({ mcp, store });
  const idea = new IdeaIntegration({ store, host, manager: mcp });
  try {
    const sessions = new Set(store.sessions().map(session => session.id));
    attachments.sweep(30, id => sessions.has(id));
    // 删除会话时清理快照、导出与长输出目录：启动时清扫历史残留，只动会话已不存在的目录。
    for (const kind of SESSION_RUNTIME_DIRS) {
      for (const name of subdirectories(join(home, kind))) {
        if (isPortablePathSegment(name) && !sessions.has(name)) removeSessionFiles(name);
      }
    }
  } catch {
    // 会话删除后的附件残留可在下次启动时继续清理。
  }
  const browser = new BrowserManager(store, streams.publish, host.browser, writer);
  const island = new IslandBridge(islandBridgePath);
  const gate = persistentPermissionGate(store, (type, data, replayTurnId, eventId, createdAt) => {
    if (type === 'approval_required' && 'sessionId' in data) queues.pause(data.sessionId, '需要审批，处理后请手动继续');
    publishAll(type, data, replayTurnId, eventId, createdAt);
  }, pending => island.syncPendingApprovals(pending), writer);
  // 解析当前会话模型（内置会话按 activeProvider/activeModel 或默认模型；共享连接按 models.resolveUtilityTarget 校验）。
  const resolveSessionVisionModel = (sessionId?: string): {
    selection?: ReturnType<Models['select']>;
    providerId: string;
    providerName: string;
    modelId: string;
    support: VisionCapabilitySupport;
    source: string;
    verifiedAt?: string;
    detail: string;
  } | null => {
    try {
      if (sessionId) {
        const session = store.session(sessionId);
        if (session.activeHarness && session.activeHarness !== 'creaone-native') {
          return null;
        }
        const selection = session.activeProvider && session.activeModel
          ? models.select(session.activeProvider, session.activeModel)
          : models.select();
        const vision = models.resolveVisionSupport(selection);
        return {
          selection,
          providerId: selection.provider.id,
          providerName: selection.provider.name,
          modelId: selection.id,
          support: vision.support,
          source: vision.source,
          ...(vision.verifiedAt ? { verifiedAt: vision.verifiedAt } : {}),
          detail: vision.detail,
        };
      }
      const selection = models.select();
      const vision = models.resolveVisionSupport(selection);
      return {
        selection,
        providerId: selection.provider.id,
        providerName: selection.provider.name,
        modelId: selection.id,
        support: vision.support,
        source: vision.source,
        ...(vision.verifiedAt ? { verifiedAt: vision.verifiedAt } : {}),
        detail: vision.detail,
      };
    } catch {
      return null;
    }
  };
  const resolveUtilityVisionModel = () => {
    const utility = models.resolveUtility();
    if (!utility.target || utility.availability !== 'ready' || !utility.selection) return null;
    const vision = models.resolveVisionSupport(utility.selection);
    return {
      selection: utility.selection,
      providerId: utility.selection.provider.id,
      providerName: utility.providerName ?? utility.selection.provider.name,
      modelId: utility.selection.id,
      ...(utility.target.connectionId ? { connectionId: utility.target.connectionId } : {}),
      support: vision.support,
      source: vision.source,
      ...(vision.verifiedAt ? { verifiedAt: vision.verifiedAt } : {}),
      detail: vision.detail,
    };
  };
  const visionSourceLabel = (source: string) => {
    switch (source) {
      case 'verified': return '实测已验证';
      case 'discovered': return '接口声明';
      case 'official': return '官方规格';
      case 'heuristic': return '型号推断';
      default: return '能力未知';
    }
  };
  const computeVisionStatus = (sessionId?: string): ComputerUseVisionStatus => {
    const cuConfig = store.computerUseConfig();
    const sessionModel = resolveSessionVisionModel(sessionId);
    const utilityModel = resolveUtilityVisionModel();
    const base = {
      sessionModel: sessionModel ? {
        providerId: sessionModel.providerId,
        providerName: sessionModel.providerName,
        modelId: sessionModel.modelId,
        support: sessionModel.support,
        source: sessionModel.source,
      } : null,
      utilityModel: utilityModel ? {
        providerId: utilityModel.providerId,
        providerName: utilityModel.providerName,
        modelId: utilityModel.modelId,
        support: utilityModel.support,
        source: utilityModel.source,
        ...(utilityModel.connectionId ? { connectionId: utilityModel.connectionId } : {}),
      } : null,
    };
    if (cuConfig.visionModel) {
      const target = cuConfig.visionModel;
      const resolved = models.resolveUtilityTarget(target);
      if (!resolved.selection || resolved.availability !== 'ready') {
        return {
          ...base, available: false, source: 'override', support: 'unknown',
          capabilitySource: 'unknown',
          locateModel: null, testTarget: null,
          remediation: '请在高级设置中重新选择可用的视觉模型，或切回自动匹配；普通语义操作不受影响。',
          requiresDestinationConfirm: !cuConfig.visionServiceAllowed,
          summary: `高级设置指定的视觉模型不可用：${resolved.detail}。普通语义操作不受影响。`,
        };
      }
      const vision = models.resolveVisionSupport(resolved.selection);
      const providerName = resolved.providerName ?? target.providerId;
      const targetInfo = {
        providerId: target.providerId,
        providerName,
        modelId: target.modelId,
        ...(target.connectionId ? { connectionId: target.connectionId } : {}),
      };
      if (vision.support === 'unsupported') {
        return {
          ...base, available: false, source: 'override', support: 'unsupported',
          capabilitySource: vision.source,
          ...(vision.verifiedAt ? { verifiedAt: vision.verifiedAt } : {}),
          locateModel: targetInfo,
          testTarget: null,
          remediation: '请在高级设置中更换支持图片的视觉模型，或清空覆盖以自动匹配；普通语义操作不受影响。',
          requiresDestinationConfirm: !cuConfig.visionServiceAllowed,
          summary: `高级设置指定的模型「${target.modelId} · ${providerName}」不支持图片输入（${vision.detail}）。普通语义操作不受影响。`,
        };
      }
      const isUnknown = vision.support === 'unknown';
      return {
        ...base, available: true, source: 'override', support: vision.support,
        capabilitySource: vision.source,
        ...(vision.verifiedAt ? { verifiedAt: vision.verifiedAt } : {}),
        locateModel: targetInfo,
        testTarget: isUnknown ? targetInfo : null,
        remediation: isUnknown ? '可点击「测试图片能力」确认该覆盖模型是否真正支持图片输入。' : null,
        requiresDestinationConfirm: !cuConfig.visionServiceAllowed,
        summary: isUnknown
          ? `已指定视觉覆盖模型：${target.modelId} · ${providerName}（图片能力暂未确认）${cuConfig.visionServiceAllowed ? '' : '（首次发送截图前会请你确认）'}`
          : `视觉能力可用：${target.modelId} · ${providerName}（${visionSourceLabel(vision.source)}，高级设置覆盖）${cuConfig.visionServiceAllowed ? '' : '（首次发送截图前会请你确认）'}`,
      };
    }
    if (sessionModel?.support === 'supported') {
      return {
        ...base, available: true, source: 'session', support: 'supported',
        capabilitySource: sessionModel.source as ComputerUseVisionStatus['capabilitySource'],
        ...(sessionModel.verifiedAt ? { verifiedAt: sessionModel.verifiedAt } : {}),
        locateModel: {
          providerId: sessionModel.providerId,
          providerName: sessionModel.providerName,
          modelId: sessionModel.modelId,
        },
        testTarget: null,
        remediation: null,
        requiresDestinationConfirm: !cuConfig.sessionImageProjection,
        summary: `视觉能力可用：${sessionModel.modelId} · ${sessionModel.providerName}（${visionSourceLabel(sessionModel.source)}，已自动匹配当前会话模型）${cuConfig.sessionImageProjection ? '' : '（首次发送截图前会请你确认）'}`,
      };
    }
    if (utilityModel?.support === 'supported') {
      return {
        ...base, available: true, source: 'utility', support: 'supported',
        capabilitySource: utilityModel.source as ComputerUseVisionStatus['capabilitySource'],
        ...(utilityModel.verifiedAt ? { verifiedAt: utilityModel.verifiedAt } : {}),
        locateModel: {
          providerId: utilityModel.providerId,
          providerName: utilityModel.providerName,
          modelId: utilityModel.modelId,
          ...(utilityModel.connectionId ? { connectionId: utilityModel.connectionId } : {}),
        },
        testTarget: null,
        remediation: null,
        // 自动匹配的辅助模型绝不继承对其他覆盖模型的预授权，首次发送前必须单独确认目的地。
        requiresDestinationConfirm: true,
        summary: `视觉能力可用：${utilityModel.modelId} · ${utilityModel.providerName}（${visionSourceLabel(utilityModel.source)}，已自动匹配全局辅助模型；首次发送截图前会请你确认）`,
      };
    }
    if (sessionModel?.support === 'unknown') {
      return {
        ...base, available: false, source: 'none', support: 'unknown',
        capabilitySource: 'unknown',
        locateModel: null,
        testTarget: {
          providerId: sessionModel.providerId,
          providerName: sessionModel.providerName,
          modelId: sessionModel.modelId,
        },
        remediation: '可点击「测试图片能力」用合成测试图验证当前模型，或在高级设置中指定支持图片的视觉模型；普通语义操作不受影响。',
        requiresDestinationConfirm: true,
        summary: `暂无法确认当前模型「${sessionModel.modelId} · ${sessionModel.providerName}」的图片能力；普通语义操作可直接使用。`,
      };
    }
    if (utilityModel?.support === 'unknown') {
      return {
        ...base, available: false, source: 'none', support: 'unknown',
        capabilitySource: 'unknown',
        locateModel: null,
        testTarget: {
          providerId: utilityModel.providerId,
          providerName: utilityModel.providerName,
          modelId: utilityModel.modelId,
          ...(utilityModel.connectionId ? { connectionId: utilityModel.connectionId } : {}),
        },
        remediation: '可点击「测试图片能力」验证全局辅助模型，或在高级设置中指定支持图片的视觉模型；普通语义操作不受影响。',
        requiresDestinationConfirm: true,
        summary: `${sessionModel ? `当前会话模型「${sessionModel.modelId} · ${sessionModel.providerName}」不支持图片输入，` : ''}暂无法确认全局辅助模型「${utilityModel.modelId} · ${utilityModel.providerName}」的图片能力；普通语义操作可直接使用。`,
      };
    }
    const reason = sessionModel
      ? `当前会话模型「${sessionModel.modelId} · ${sessionModel.providerName}」不支持图片输入`
      : '未检测到可用于视觉定位的会话模型';
    return {
      ...base, available: false, source: 'none', support: sessionModel?.support ?? 'unknown',
      capabilitySource: sessionModel ? (sessionModel.source as ComputerUseVisionStatus['capabilitySource']) : 'unknown',
      locateModel: null,
      testTarget: null,
      remediation: '请在模型服务中添加支持图片的模型，或在高级设置中指定视觉模型；普通语义操作可直接使用。',
      requiresDestinationConfirm: true,
      summary: `${reason}，且未配置支持图片的辅助模型或覆盖模型；视觉定位暂不可用，但普通语义操作可直接使用。`,
    };
  };
  // 电脑操作默认关闭：未启用时不启动 helper，也不向任何 Agent 注册 desktop_* 工具。
  // 审批与同轮拒绝事实和主 Agent、Worker、宿主工具共用同一份登记处（编排引擎稍后创建，这里只在调用时读取）。
  const desktop = new DesktopControlManager({
    store, gate, publish: publishAll, writer,
    ...(host.desktop ? { bridge: host.desktop } : {}),
    denials: {
      wasDeniedInTurn: (sessionId, turnId, fingerprint) => orchestrator.wasDeniedInTurn(sessionId, turnId, fingerprint),
      noteDeniedOperation: (sessionId, turnId, fingerprint) => orchestrator.noteDeniedOperation(sessionId, turnId, fingerprint),
    },
    visionStatus: computeVisionStatus,
    // 视觉定位按「高级覆盖 > 当前会话支持视觉模型 > 全局辅助支持视觉模型」自动解析，不静默使用不支持视觉的模型。
    vision: context => {
      const cuConfig = store.computerUseConfig();
      if (cuConfig.visionModel) {
        const target = cuConfig.visionModel;
        const resolved = models.resolveUtilityTarget(target);
        if (!resolved.selection || resolved.availability !== 'ready') return { error: '视觉模型不可用：' + resolved.detail };
        const vision = models.resolveVisionSupport(resolved.selection);
        const providerName = resolved.providerName ?? target.providerId;
        if (vision.support === 'unsupported') {
          return { error: `高级设置指定的模型「${target.modelId} · ${providerName}」不支持图片输入` };
        }
        return {
          model: models.connect(resolved.selection),
          providerId: target.providerId,
          providerName,
          modelId: target.modelId,
          ...(target.connectionId ? { connectionId: target.connectionId } : {}),
          source: 'override',
          onUnsupportedVision: () => models.markVisionSupport(target.providerId, target.modelId, false, resolved.selection),
        };
      }
      const sessionModel = resolveSessionVisionModel(context?.sessionId);
      if (sessionModel?.selection && sessionModel.support === 'supported') {
        return {
          model: models.connect(sessionModel.selection),
          providerId: sessionModel.providerId,
          providerName: sessionModel.providerName,
          modelId: sessionModel.modelId,
          source: 'session',
          onUnsupportedVision: () => models.markVisionSupport(sessionModel.providerId, sessionModel.modelId, false, sessionModel.selection),
        };
      }
      const utilityModel = resolveUtilityVisionModel();
      if (utilityModel?.selection && utilityModel.support === 'supported') {
        return {
          model: models.connect(utilityModel.selection),
          providerId: utilityModel.providerId,
          providerName: utilityModel.providerName,
          modelId: utilityModel.modelId,
          ...(utilityModel.connectionId ? { connectionId: utilityModel.connectionId } : {}),
          source: 'utility',
          onUnsupportedVision: () => models.markVisionSupport(utilityModel.providerId, utilityModel.modelId, false, utilityModel.selection),
        };
      }
      return { error: computeVisionStatus(context?.sessionId).summary };
    },
  });
  const publishTurn: Publish = (type, data, replayTurnId, eventId, createdAt) => {
    if ('sessionId' in data) {
      if (type === 'turn_completed' && 'finishReason' in data) {
        if (data.finishReason === 'aborted') queues.pause(data.sessionId, '上一轮已停止');
      } else if (type === 'turn_error' && !('recoverable' in data && data.recoverable)) {
        queues.pause(data.sessionId, '上一轮执行失败');
      }
    }
    // 内置轮次和外部引擎共用这里的运行事件。状态桥只接收结构化动作摘要。
    if ('turnId' in data && typeof data.turnId === 'string') {
      const { turnId } = data;
      // 轮次结束（完成、出错或中止）即本轮桌面授权结束：冻结旧租约并释放帧，等待 helper 确认。
      if ((type === 'turn_completed' || type === 'turn_error') && 'sessionId' in data) {
        void desktop.settleTurn(data.sessionId, turnId);
      }
      if (type === 'turn_started' && 'harnessId' in data && typeof data.harnessId === 'string' && 'sessionId' in data) {
        const { harnessId, sessionId } = data;
        const cwd = store.workspace(store.session(sessionId).workspaceId).rootPath ?? undefined;
        const preset = harnessId.startsWith('acp-') ? store.customAcpHarnesses()[harnessId]?.presetId : undefined;
        island.upsertTurn(turnId, harnessId, '普通对话', cwd, preset);
      } else if (type === 'tool_call' && 'toolName' in data && 'args' in data) {
        island.updateTurnSummary(turnId, summarizeToolAction(data.toolName, data.args, false));
      } else if (type === 'tool_result' && 'ok' in data) {
        island.updateTurnSummary(turnId, data.ok ? '工具调用已完成' : '工具调用失败');
      } else if (type === 'text_delta') {
        island.updateTurnSummary(turnId, '正在生成回复');
      } else if (type === 'turn_completed' && 'finishReason' in data) {
        island.finishTurn(turnId, data.finishReason === 'aborted' ? 'cancelled' : 'completed');
      } else if (type === 'turn_error' && !('recoverable' in data && data.recoverable)) {
        island.finishTurn(turnId, 'failed');
      }
    }
    if (type === 'tool_result') scheduleIndex();
    publishAll(type, data, replayTurnId, eventId, createdAt);
    // 新轮开始后引导与停止并发送的能力随之变化，只通知界面重新查询。
    if (type === 'turn_started' && 'sessionId' in data) {
      turnInput.capabilitiesChanged(data.sessionId, 'turnId' in data ? data.turnId : undefined);
      personalAssistant?.notifyTopicRuntimeChanged(data.sessionId);
    } else if ((type === 'turn_completed' || type === 'turn_error') && 'sessionId' in data) {
      personalAssistant?.notifyTopicRuntimeChanged(data.sessionId);
    }
  };
  const taskUsage = new TaskUsageTracker({
    store,
    writer,
    publish: publishAll,
    budgetLedger: taskBudgetLedger,
    resolveCostConversion: () => {
      const costConfig = store.costDisplayConfig();
      const rateStatus = exchangeRates.getStatus(costConfig);
      return { targetCurrency: costConfig.displayCurrency, fallbackRates: rateStatus.rates };
    },
  });
  const assistantTools = new AssistantToolController(() => personalAssistant);
  const loop = new AgentLoop(store, snapshots, models, publishTurn, mcp, browser, projectActionExecutor, gate, attachments, taskUsage,
    (id, turnId) => queues.takeInstruction(id, turnId), writer, desktop, undefined, assistantTools, taskBudgetLedger, promptCacheDiagnostics, contextDelivery);
  loop.setSharedSelectionResolver((connectionId, modelId) => sharedModels.resolveSelection(connectionId, modelId));
  const native = new NativeAdapter(loop, store, models);
  const acpAdapter = ({ envCipher, ...config }: StoredAcpHarness) => new AcpAdapter({
    ...config, envKeys: Object.keys(envCipher).sort(),
    readEnv: () => Object.fromEntries(Object.entries(envCipher).map(([key, value]) => [key, host.decrypt(value)])),
  });
  const storedHarnessProbes = store.harnessProbes();
  let harnessUpdateTimer: NodeJS.Timeout | undefined;
  const pendingUpdatedHarnesses = new Set<string>();
  const scheduleHarnessesUpdated = (harnessId: string) => {
    if (shutdown.signal.aborted) return;
    pendingUpdatedHarnesses.add(harnessId);
    if (harnessUpdateTimer) return;
    harnessUpdateTimer = setTimeout(() => {
      harnessUpdateTimer = undefined;
      const harnessIds = [...pendingUpdatedHarnesses];
      pendingUpdatedHarnesses.clear();
      if (!harnessIds.length || shutdown.signal.aborted) return;
      streams.broadcastGlobal('harnesses_updated', { at: new Date().toISOString(), harnessIds });
    }, 150);
    harnessUpdateTimer.unref?.();
  };
  // 自定义 ACP 实例排在内置引擎之后：正常情况下 id 由 acp- 前缀保证不冲突，
  // 历史上经 API 手动指定的内置 id（如 omp）以内置引擎为准，配置原样保留在库里，不静默迁移。
  const registry = new HarnessRegistry(
    [native, ...Object.values(store.customAcpHarnesses()).map(acpAdapter), ...externalHarnesses], id => store.harnessConfig(id) ?? {},
    {
      sharedModelReady: (id, config) => Boolean(config.sharedConnectionId && config.sharedModelId &&
        sharedModels.canUse(id, config.sharedConnectionId, config.sharedModelId)),
      onProbed: info => scheduleHarnessesUpdated(info.id),
      probeCache: {
        get: id => storedHarnessProbes[id],
        set: (id, record) => {
          storedHarnessProbes[id] = record;
          void writer.run({ type: 'saveHarnessProbes', records: { ...storedHarnessProbes } }).catch(() => {});
        },
        remove: id => {
          delete storedHarnessProbes[id];
          void writer.run({ type: 'saveHarnessProbes', records: { ...storedHarnessProbes } }).catch(() => {});
        },
      },
    },
  );
  registryRef = registry;
  const shutdown = new AbortController();
  const externalSessions = new ExternalSessions({ store, registry, signal: shutdown.signal });
  const magpie = new MagpieStatusMonitor(models);
  let indexTimer: NodeJS.Timeout | undefined;
  let storageTimer: NodeJS.Timeout | undefined;
  let retentionTimer: NodeJS.Timeout | undefined;
  // 单次调度只保留一个计时器或在途批次。前台工作结束后再领取下一批。
  function scheduleIndex(delay = 800) {
    if (indexTimer || shutdown.signal.aborted) return;
    indexTimer = setTimeout(async () => {
      let next: number | undefined;
      try {
        if (compacting || jobs.foregroundBusy) next = 50;
        else if (store.get('SELECT 1 FROM log_search WHERE raw_start IS NULL OR segments IS NULL OR sample IS NULL LIMIT 1')) {
          await jobs.run({ type: 'index' }, shutdown.signal);
          next = jobs.foregroundBusy ? 50 : 2;
        }
      } catch {
        // 下一次写入或启动时重试，期间仍能检索原文。
      } finally {
        indexTimer = undefined;
        if (next !== undefined) scheduleIndex(next);
      }
    }, delay).unref();
  }

  // 只预热当前长会话。切换会话时取消旧批次，前台查询到达时在批次边界让出线程。
  let sourceWarmup: AbortController | undefined;
  function warmFileSources(sessionId?: string) {
    sourceWarmup?.abort();
    sourceWarmup = undefined;
    if (!sessionId || shutdown.signal.aborted) return;
    const controller = sourceWarmup = new AbortController();
    const { signal } = controller;
    let timer: NodeJS.Timeout;
    const schedule = (delay: number) => {
      if (signal.aborted) return;
      timer = setTimeout(async () => {
        if (mutations || compacting || jobs.foregroundBusy || agent.isActive(sessionId)) return schedule(150);
        try {
          const result = await jobs.run({ type: 'sourceIndex', sessionId }, signal) as { pending: boolean };
          if (result.pending) schedule(30);
        } catch {
          // 会话可能已删除。下次打开时从已提交的游标继续。
        }
      }, delay).unref();
    };
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    schedule(250);
  }

  async function queryDatabase(res: ServerResponse, job: DatabaseJob, preview?: (value: ArtifactPreview) => void) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    if (res.destroyed) cancel();
    try { return await jobs.run(job, controller.signal, preview); }
    finally { res.off('close', cancel); }
  }
  const deletingWorkspaces = new Set<string>();
  const deletingSessions = new Set<string>();
  const updatingVersions = new Set<string>();
  // 跨引擎统一的会话标题自动总结服务（内置引擎 / 外部引擎 / 编排流水线共用，关闭前统一等待）。
  const titles = new SessionTitleService({ store, writer, models, publish: publishTurn, signal: shutdown.signal });
  let dag: DagWorkflowEngine | undefined;
  const dagTriggersInFlight = new Set<string>();
  const orchestrator: OrchestratorEngine = new OrchestratorEngine({
    store, writer, registry, checkpoints, gate, usage: taskUsage, publish: publishAll, home, island,
    sharedModels, budgetLedger: taskBudgetLedger,
    ...(Number(process.env.CREAONE_WORKER_IDLE_TIMEOUT_MS) > 0 ? { workerIdleTimeoutMs: Number(process.env.CREAONE_WORKER_IDLE_TIMEOUT_MS) } : {}),
    isMasterActive: context => agent.isMasterActive(context) ||
      (context.masterHarness === NATIVE_HARNESS &&
        (pipeline.isTurnActive(context.sessionId, context.turnId) || dag?.isTurnActive(context.sessionId, context.turnId) === true)),
    onTaskRunning: task => pipeline.taskRunning(task),
    onTaskTrace: (task, trace, output) => pipeline.taskTrace(task, trace, output),
    onTaskValidationResult: (task, result) => pipeline.taskValidationResult(task, result),
    onDraftSubmitted: (task, draft) => pipeline.draftSubmitted(task, draft),
    draftBlockers: task => [...pipeline.draftBlockers(task), ...(dag?.draftBlockers(task) ?? [])],
    onTaskMerged: (task, mergedFiles) => pipeline.taskMerged(task, mergedFiles),
    onSettled: id => advanceSession(id),
    withRepoLock: (id, repo, work) => agent.withCheckpointLock(id, repo, work),
    acquireWorkspaceLock: (id, rootPath, taskId, signal) => agent.acquireWorkspaceWriteLock(id, rootPath, taskId, signal),
  });
  const sessionHostTools = new SessionHostTools({
    store, writer, snapshots, browser, mcp, gate, publish: publishAll, denials: orchestrator, desktop, assistantTools,
    onDesktopTelemetry: event => agent.recordDesktopTelemetry(event),
    onSkillLoaded: (sessionId, turnId, notice) => agent.recordSkillLoaded(sessionId, turnId, notice),
  });
  const orchestratorMcp = new OrchestratorMcpServer(
    orchestrator, context => agent.isMasterActive(context), sessionHostTools);
  const diagnostics = new RuntimeDiagnosticsStore({ dataDir: home });
  orchestrator.setCheckpointCleaner((sessionId, repoRoot, opts) => checkpoints.cleanupSessionRepo(sessionId, repoRoot, opts));
  const agent: SessionRouter = new SessionRouter({
    store, writer, native, registry, checkpoints, snapshots, gate, publish: publishTurn, orchestrator, orchestratorMcp, attachments, titles,
    diagnostics, budgetLedger: taskBudgetLedger, prefixDiagnostics: promptCacheDiagnostics, contextDelivery,
    fastshGuidance: context => sessionHostTools.fastshGuidance(context),
    desktopGuidance: ({ sessionId, userText }) => desktop.promptGuidance(sessionId, userText !== undefined ? { userText } : undefined),
    releaseFastshSession: sessionId => mcp.releaseFastshSession(sessionId),
    sharedModels,
    externalSessionContinuity: externalSessions,
    onCapabilitiesChanged: (id, turnId) => turnInput.capabilitiesChanged(id, turnId),
    // 写锁释放（Worker 等待者已先获锁）后唤醒等待自动继续的队列；queues 在下方构造，
    // 闭包只会在首轮释放时调用，那时已完成初始化。关机期间不唤醒，避免把临时阻塞落成永久失败。
    onWorkspaceWriteReleased: () => { if (!shutdown.signal.aborted) queues.wakeRetryableBlocked(); },
    onSettled: id => advanceSession(id),
    onAssistantTopicEnginePromoted: sessionId => personalAssistant?.notifyTopicRuntimeChanged(sessionId),
    // 停止后台 Worker 前先登记停止意图：落定后不发完成通知。主 Agent 仍在运行时，队列由它的
    // “轮次已中止”事件暂停；只有主 Agent 已结束、没有这个事件时才在这里先暂停队列，落定后不自动推进。
    onBackgroundStop: (id, masterRunning, turnId) => {
      taskResults.stopSession(id);
      projectControl?.requestBackgroundStop(id, masterRunning, turnId);
      if (!masterRunning) queues.pause(id, '后台子 Agent 已停止，请手动继续');
    },
  });
  const pipeline = new WorkflowPipelineEngine({
    store, registry, orchestrator, publish: publishAll, island, titles, attachments, sharedModels,
    projectActionExecutor, budgetLedger: taskBudgetLedger, contextDelivery, prefixDiagnostics: promptCacheDiagnostics,
    assertSessionIdle(id, ignoreQueue = false) {
      assertSessionAvailable(id);
      if (!ignoreQueue && queues.get(id).items.length) throw new ApiError(40301, '请先处理待发送指令再启动流水线');
      if (agent.isActive(id) || orchestrator.hasActiveTasks(id)) throw new ApiError(40301, '该会话已有进行中的轮次或协同任务');
    },
    onSettled(id, status) {
      if (shutdown.signal.aborted) return;
      if (status === 'completed') advanceSession(id);
      else if (status === 'cancelled') queues.pause(id, '编排已停止');
      else if (status === 'halted') queues.pause(id, '编排已暂停，请核对后继续');
      else queues.pause(id, '编排执行失败');
    },
  });
  dag = new DagWorkflowEngine({
    store, orchestrator, publish: publishAll, projectActionExecutor, budgetLedger: taskBudgetLedger,
    resolvePromptBudget: ({ sessionId, harnessId, modelBinding }) => {
      const resolved = resolvePromptBudgetForBinding({
        sessionId, harnessId, modelBinding, store, models, sharedModels,
      });
      return resolved ? { maxInputTokens: resolved.maxInputTokens } : undefined;
    },
    resolveModelBinding: (harnessId, node, sessionId, nativeModelIds) => sharedModels.resolveModelBinding(harnessId, {
      modelSource: node.modelSource,
      ...(node.sharedConnectionId ? { sharedConnectionId: node.sharedConnectionId } : {}),
      ...(node.modelId ? { modelId: node.modelId } : {}),
    }, harnessId === NATIVE_HARNESS && sessionId ? store.session(sessionId).activeModel : '',
    nativeModelIds ? { nativeModelIds } : undefined),
    validateModelBinding: (harnessId, binding) => sharedModels.validateBinding(harnessId, binding),
    checkNativeModel(modelId) {
      try {
        models.select(undefined, modelId || undefined);
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async probeHarness(harnessId) {
      try {
        const info = await registry.inspect(harnessId);
        return {
          name: info.name, available: info.available && registry.has(harnessId),
          authenticated: info.authenticated, nativeAuthenticated: info.nativeAuthenticated,
          reason: info.reason,
          nativeModelIds: Array.isArray(info.models) ? info.models.map(model => model.id) : undefined,
        };
      } catch (error) {
        return {
          name: registry.has(harnessId) ? registry.get(harnessId).name : harnessId,
          available: false, authenticated: false,
          reason: error instanceof Error ? error.message : '引擎探测失败，请检查设置',
        };
      }
    },
    assertCanStart(id) {
      assertSessionAvailable(id);
      if (agent.isActive(id) || pipeline.hasActiveRun(id) || orchestrator.hasActiveTasks(id) || dag?.hasActiveRun(id)) {
        throw new ApiError(40301, '该会话已有进行中的轮次或编排任务');
      }
    },
    onSettled(id, status) {
      if (shutdown.signal.aborted) return;
      if (status === 'completed') advanceSession(id);
      else if (status === 'cancelled') queues.pause(id, '自由编排已停止');
      else if (status === 'blocked') queues.pause(id, '自由编排已暂停，请核对后继续');
      else queues.pause(id, '自由编排执行失败');
    },
  });
  resolveActiveTurnId = (sessionId: string) =>
    agent.activeTurnId(sessionId) ?? pipeline.activeTurnId(sessionId) ?? dag?.activeTurnId(sessionId);
  const seededDagApprovals = new Map<string, string[]>();
  for (const target of dag.pendingApprovalTargets()) {
    if (!target.dagRunId) continue;
    const ids = seededDagApprovals.get(target.dagRunId) ?? [];
    ids.push(target.approvalId);
    seededDagApprovals.set(target.dagRunId, ids);
  }
  for (const [runId, ids] of seededDagApprovals) {
    dagPendingSignatures.set(runId, approvalSignature(ids));
  }
  const turnInputOperations = new TurnInputOperations(store);
  const guidance = new GuidanceTracker({
    operations: turnInputOperations, publish: publishAll, transaction: work => store.transaction(work),
    onSettled: sessionId => { advanceSession(sessionId); },
  });
  const queues: MessageQueues = new MessageQueues({
    store, agent, publish: publishAll, hasPending: id => gate.hasPending(id),
    acceptsInstruction: (id, turnId, input) => agent.acceptsInstruction(id, turnId, input),
    isBusy(id) {
      return agent.isActive(id) || pipeline.hasActiveRun(id) || dag?.hasActiveRun(id) === true || orchestrator.hasActiveTasks(id);
    },
    checkAvailable(id) {
      const { workspaceId } = store.session(id);
      assertSessionNotDeleting(id, workspaceId);
    },
    startWorkflow: async (id, input, consumeQueueItem) => {
      await pipeline.startQueued(id, input, consumeQueueItem);
    },
    startDag: async (runId, consumeQueueItem) => {
      dag?.startQueued(runId, consumeQueueItem);
    },
    editDagPrompt: (runId, prompt) => dag?.editQueuedPrompt(runId, prompt),
    cancelQueuedDag: runId => dag?.cancelQueuedInTransaction(runId),
    cancelQueuedExecutionRun: (runId, reason) => { projectControl?.cancelQueuedExecutionRun(runId, reason); },
    priority: { pending: id => turnInput.hasPending(id), settle: id => { turnInput.advance(id); } },
    guidance,
  });
  personalAssistant = new PersonalAssistantService({
    store,
    now: assistantNow,
    memoryUpkeepIntervalMs,
    signal: shutdown.signal,
    broadcast: payload => streams.broadcastGlobal('assistant_updated', payload),
    getRunningEngine: sessionId => agent.activeTurnEngine(sessionId),
    validateEngineSpec: spec => {
      const harnessId = spec.harnessId.trim();
      if (!registry.has(harnessId)) {
        throw new ApiError(40001, `所选引擎不存在：${harnessId}`);
      }
      if (harnessId === NATIVE_HARNESS) {
        const providerId = spec.providerId.trim();
        const modelId = spec.modelId.trim();
        if (!providerId && !modelId) {
          return { harnessId: NATIVE_HARNESS, providerId: '', modelId: '', modelSource: 'default' };
        }
        const selected = models.select(providerId || undefined, modelId || undefined);
        return {
          harnessId: NATIVE_HARNESS,
          providerId: selected.provider.id,
          modelId: selected.id,
          modelSource: 'native',
        };
      }
      if (spec.modelSource === 'default') {
        return { harnessId, providerId: '', modelId: '', modelSource: 'default' };
      }
      if (spec.modelSource === 'creaone') {
        const providerId = spec.providerId.trim();
        const modelId = spec.modelId.trim();
        if (!providerId || !modelId) {
          throw new ApiError(40001, '请选择已配置的 CreaOne 共享模型连接与具体模型');
        }
        if (!sharedModels.canUse(harnessId, providerId, modelId)) {
          throw new ApiError(40001, '所选 CreaOne 共享模型连接不可用或与该引擎不兼容');
        }
        return { harnessId, providerId, modelId, modelSource: 'creaone' };
      }
      const modelId = spec.modelId.trim();
      if (!modelId) {
        throw new ApiError(40001, '请选择具体的引擎原生模型，或改为跟随引擎默认');
      }
      const probedModels = registry.cachedInfo?.(harnessId)?.models ?? [];
      if (probedModels.length > 0 && !probedModels.some(item => item.id === modelId)) {
        throw new ApiError(40001, `模型「${modelId}」不在引擎「${harnessId}」的可用清单中`);
      }
      return { harnessId, providerId: '', modelId, modelSource: 'native' };
    },
    onOutboxCreated: () => {
      projectControl?.wakePending();
    },
    onWorkspaceRevoked: (_revokedWorkspaceIds, detail) => {
      for (const run of detail.cancelledRuns) {
        if (run.sessionId) {
          queues.removeExecutionRun(run.sessionId, run.runId, run.queueItemId);
        }
      }
    },
    // 真实完整轮次检查执行器：直连受限只读、已授权的 Agent 执行链路，严禁伪装用户 prompt 为结果。
    fullTurnRunner: async (watch, ctx) => {
      const pa = personalAssistant!;
      const profile = pa.getProfile();
      if (watch.workspaceId && !pa.repository.isWorkspaceAuthorized(watch.workspaceId, profile)) {
        return {
          status: 'failed', matched: false, anomaly: false,
          error: '守望关联项目授权已被撤销，拒绝执行完整轮次检查',
          summary: '项目授权已撤销',
          usageTrackedByRuntime: true,
          noModelExecution: true,
        };
      }
      const workspaceId = watch.workspaceId ?? PERSONAL_WORKSPACE_ID;
      const condHarness = typeof watch.watchCondition.harnessId === 'string' && watch.watchCondition.harnessId.trim()
        ? watch.watchCondition.harnessId.trim() : '';
      const harnessId = condHarness || profile.defaultHarnessId || NATIVE_HARNESS;
      if (!registry.has(harnessId)) {
        return {
          status: 'failed', matched: false, anomaly: false,
          error: `所选检查引擎不存在：${harnessId}`,
          summary: '检查引擎不可用',
          usageTrackedByRuntime: true,
          noModelExecution: true,
        };
      }
      let checkSession: { id: string };
      try {
        checkSession = await writer.run<{ id: string }>({
          type: 'createSession',
          input: {
            workspaceId,
            title: `守望检查 · ${watch.title}`,
            harnessId,
            permissionMode: 'standard',
          },
        });
      } catch (error) {
        // M04：创建检查会话失败时尚未发起任何模型请求，显式标记 noModelExecution=true 以释放预占。
        const msg = error instanceof Error ? error.message : String(error);
        return {
          status: 'failed', matched: false, anomaly: false,
          error: msg, summary: `创建检查会话失败：${msg}`,
          evidence: { harnessId },
          usageTrackedByRuntime: true,
          noModelExecution: true,
        };
      }
      pa.registerWatchCheckSession(checkSession.id);
      const checkPrompt = [
        `你正在执行一项受限只读的定时/守望检查任务（scheduledFor: ${ctx.scheduledFor}）。`,
        `任务标题：${watch.title}`,
        `检查要求：${watch.prompt}`,
        '请严格基于实际检查结果，仅输出一个 JSON 对象作为最终结论（不要虚构事实，不要输出多余说明）：',
        '```json',
        '{"status":"normal 或 anomaly","summary":"简洁且可核验的真实检查结论"}',
        '```',
      ].join('\n');
      let turnId = '';
      let readyResolved = false;
      try {
        const started = agent.start(
          checkSession.id,
          {
            content: checkPrompt,
            harnessId,
            ...(profile.defaultModelId ? { modelId: profile.defaultModelId } : {}),
            ...(profile.defaultProviderId ? { providerId: profile.defaultProviderId } : {}),
            ...(profile.defaultModelSource && profile.defaultModelSource !== 'default'
              ? { modelSource: profile.defaultModelSource } : {}),
          },
          undefined,
          undefined,
          undefined,
          { forceReadOnly: true, disableOrchestration: true },
        );
        turnId = started.turnId;
        // N02：agent.start 返回后立即同步绑定轮次关联，确保内置引擎同步发出的 revision=1 首帧用量快照能命中冻结领取日。
        ctx.onRuntimeTurnStarted?.({ sessionId: checkSession.id, turnId });
        const settled = await new Promise<{
          type: 'turn_completed' | 'turn_error' | 'aborted' | 'prestart_error';
          data: Record<string, unknown>;
          text: string;
        }>(resolve => {
          const timer = setTimeout(() => {
            watchTurnWaiters.delete(turnId);
            void agent.abort(checkSession.id, turnId).catch(() => {});
            resolve({ type: 'aborted', data: { message: '完整轮次检查超时（120s）' }, text: '' });
          }, 120_000);
          timer.unref?.();
          watchTurnWaiters.set(turnId, { text: '', resolve, timer });
          // M04/N02：started.ready 拒绝证明尚未启动模型请求，返回 prestart_error 并通过 prestartFailed 豁免预占、清理轮次绑定。
          void started.ready.then(
            () => {
              readyResolved = true;
            },
            error => {
              const existing = watchTurnWaiters.get(turnId);
              if (!existing) return;
              clearTimeout(existing.timer);
              watchTurnWaiters.delete(turnId);
              resolve({
                type: 'prestart_error',
                data: { message: error instanceof Error ? error.message : String(error) },
                text: existing.text,
              });
            },
          );
        });
        if (settled.type === 'prestart_error') {
          const msg = typeof settled.data.message === 'string' && settled.data.message.trim()
            ? settled.data.message.trim() : '完整轮次检查启动前预检失败';
          return {
            status: 'failed', matched: false, anomaly: false,
            error: msg, summary: `检查启动失败：${msg}`,
            evidence: { sessionId: checkSession.id, harnessId },
            usageTrackedByRuntime: true,
            noModelExecution: true,
            prestartFailed: true,
          };
        }
        if (settled.type === 'aborted') {
          const msg = typeof settled.data.message === 'string' ? settled.data.message : '检查被中止';
          return {
            status: 'failed', matched: false, anomaly: false,
            error: msg, summary: msg,
            evidence: { sessionId: checkSession.id, turnId, harnessId },
            usageTrackedByRuntime: true,
          };
        }
        if (settled.type === 'turn_error') {
          const msg = typeof settled.data.message === 'string' && settled.data.message.trim()
            ? settled.data.message.trim() : '完整轮次检查执行失败';
          return {
            status: 'failed', matched: false, anomaly: false,
            error: msg, summary: `检查失败：${msg}`,
            evidence: { sessionId: checkSession.id, turnId, harnessId },
            usageTrackedByRuntime: true,
          };
        }
        if (settled.data.finishReason === 'aborted') {
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '完整轮次检查被取消', summary: '检查已取消',
            evidence: { sessionId: checkSession.id, turnId, harnessId },
            usageTrackedByRuntime: true,
          };
        }
        const persistedMsg = store.get<{ payloadJson: string }>(
          `SELECT payload_json AS payloadJson FROM events
           WHERE session_id=? AND type='assistant_message' ORDER BY seq DESC LIMIT 1`,
          checkSession.id,
        );
        let rawContent = settled.text;
        if (persistedMsg?.payloadJson) {
          try {
            const p = JSON.parse(persistedMsg.payloadJson) as Record<string, unknown>;
            if (typeof p.content === 'string' && p.content.trim()) rawContent = p.content;
          } catch { /* 保留流式累计文本 */ }
        }
        const parsed = parseFullTurnWatchResult(rawContent);
        if (!parsed) {
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '检查轮次未返回可核验的结构化结论（status/summary）',
            summary: '检查输出不可解析，请核对执行会话',
            evidence: { sessionId: checkSession.id, turnId, harnessId },
            usageTrackedByRuntime: true,
          };
        }
        return {
          status: parsed.status,
          matched: parsed.status === 'anomaly',
          anomaly: parsed.status === 'anomaly',
          summary: parsed.summary,
          evidence: { sessionId: checkSession.id, turnId, harnessId, status: parsed.status },
          usageTrackedByRuntime: true,
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const notStarted = !turnId || !readyResolved;
        return {
          status: 'failed', matched: false, anomaly: false,
          error: msg, summary: `检查启动失败：${msg}`,
          evidence: { sessionId: checkSession.id, ...(!notStarted ? { turnId } : {}), harnessId },
          usageTrackedByRuntime: true,
          // L05/M04/N02：仅在未取得 turnId 或 ready 尚未完成（尚未发起任何模型请求）时明确标记未执行。
          ...(notStarted ? { noModelExecution: true, prestartFailed: true } : {}),
        };
      } finally {
        if (turnId) {
          const leftover = watchTurnWaiters.get(turnId);
          if (leftover) {
            clearTimeout(leftover.timer);
            watchTurnWaiters.delete(turnId);
          }
        }
        pa.unregisterWatchCheckSession(checkSession.id);
      }
    },
  });
  personalAssistant.ensureHomeTopic();
  projectControl = new ProjectControlService({
    home, store, writer, agent, queues, registry, models,
    assistant: personalAssistant,
    publish: publishAll,
    signal: shutdown.signal,
    isBusy: sessionId => agent.isActive(sessionId) || pipeline.hasActiveRun(sessionId) ||
      dag?.hasActiveRun(sessionId) === true || orchestrator.hasActiveTasks(sessionId),
    broadcast: payload => streams.broadcastGlobal('project_control_updated', payload),
  });
  void projectControl.start().catch(() => {});
  void personalAssistant.start().catch(() => {});
  const enqueueDag = async (
    sessionId: string,
    input: ReturnType<typeof startDagWorkflowSchema.parse>,
    beforeCommit?: (runId: string) => void,
  ) => {
    const template = await dag!.assertRunnable(sessionId, input);
    const run = dag!.queue(sessionId, input, runId => {
      beforeCommit?.(runId);
      queues.addDag(sessionId, runId, {
        title: template.workflow.name, prompt: input.prompt, attachmentCount: 0,
      }, true);
    });
    queues.advance(sessionId);
    return { run: dag!.run(run.id), queue: queues.get(sessionId) };
  };
  const turnInput = new TurnInputCoordinator({
    store, operations: turnInputOperations, queues, publish: publishAll,
    activeTurn: id => agent.turnState(id),
    abortTurn: (id, turnId) => agent.abort(id, turnId),
    busyReason(id) {
      if (shutdown.signal.aborted) return '运行时正在关闭';
      const { workspaceId } = store.session(id);
      if (updatingVersions.has(id)) return '正在更新历史版本，请稍后再试';
      if (deletingSessions.has(id) || deletingWorkspaces.has(workspaceId)) return '会话或工作空间正在删除';
      if (pipeline.hasActiveRun(id) || dag?.hasActiveRun(id)) return '编排运行中，目前只能停止编排或加入队列';
      if (orchestrator.hasActiveTasks(id)) return '仍有协同任务在执行，目前只能停止或加入队列';
      return undefined;
    },
    waitingReason(id) {
      if (shutdown.signal.aborted) return '运行时正在关闭';
      if (agent.isActive(id)) return '当前轮次仍在收尾';
      if (pipeline.hasActiveRun(id) || dag?.hasActiveRun(id)) return '编排仍在运行';
      if (orchestrator.hasActiveTasks(id)) return '协同任务仍在收尾';
      if (gate.hasPending(id)) return '仍有待处理的审批';
      return undefined;
    },
    checkAvailable: id => assertSessionAvailable(id),
    // 路由身份由会话路由按实际解析结果计算：引擎、模型、供应商地址与协议或共享连接版本。
    routeRevision: (id, input) => agent.routeIdentity(id, input),
    startTurn: (id, input, accept, reject, route) => agent.start(id, input, accept, reject, route),
  });

  /** 主轮、协同任务与流水线收尾后的唯一调度入口：未了结的优先操作先接管，空闲时才推进普通队列。 */
  function advanceSession(id: string) {
    if (shutdown.signal.aborted) return;
    void projectControl?.settleStoppedRuns(id);
    turnInput.capabilitiesChanged(id);
    if (!turnInput.advance(id)) queues.advance(id);
  }

  function storageCleanupExclusive() {
    return compacting || storageCleanupPending || updatingVersions.size > 0;
  }

  function storageWorkBusy() {
    return store.sessions().some(session =>
      agent.isActive(session.id) || orchestrator.hasActiveTasks(session.id) ||
      pipeline.hasActiveRun(session.id) || dag?.hasActiveRun(session.id) ||
      queues.get(session.id).items.length > 0 ||
      turnInput.hasPending(session.id));
  }

  function storageCleanupBusy() {
    return storageCleanupExclusive() || mutations > 0 || storageWorkBusy();
  }

  function scheduleVersionCleanup(delay?: number) {
    clearTimeout(storageTimer);
    storageTimer = undefined;
    if (shutdown.signal.aborted) return;
    const schedule = versionSchedule(store);
    if (!schedule.enabled || !schedule.nextRunAt) return;
    const due = Date.parse(schedule.nextRunAt);
    if (!Number.isFinite(due)) {
      recordVersionScheduleOutcome(store, 'schedule', 'failed', '定时计划时间无效');
      return scheduleVersionCleanup();
    }
    const wait = delay ?? Math.max(1000, Math.min(2_147_000_000, due - Date.now()));
    storageTimer = setTimeout(async () => {
      storageTimer = undefined;
      const currentSchedule = versionSchedule(store);
      if (shutdown.signal.aborted || !currentSchedule.enabled) return scheduleVersionCleanup();
      if (Date.now() < due) return scheduleVersionCleanup();
      if (storageCleanupBusy()) return scheduleVersionCleanup(60_000);
      const scheduledFor = currentSchedule.retryScheduledFor ?? currentSchedule.nextRunAt;
      const retryAttempt = currentSchedule.retryScheduledFor && currentSchedule.retryCount > 0
        ? currentSchedule.retryCount : 0;
      const timing = versionScheduleAttemptTiming(currentSchedule, scheduledFor, retryAttempt);
      const sessions = store.sessions();
      if (!sessions.length) {
        recordVersionScheduleOutcome(store, 'schedule', 'empty', '暂无会话可清理', Date.now(), timing);
        return scheduleVersionCleanup();
      }
      for (const session of sessions) updatingVersions.add(session.id);
      const startedAfter = Date.now();
      try {
        await jobs.run({
          type: 'versionStorage', sessionId: sessions[0].id,
          input: {
            action: 'run', scope: 'all', runTrigger: 'schedule',
            ...(scheduledFor ? { scheduledFor } : {}),
          },
        }, shutdown.signal);
      } catch (error) {
        if (!shutdown.signal.aborted) {
          const now = Date.now();
          const expectedFor = scheduledFor ? new Date(scheduledFor).toISOString() : null;
          const recorded = versionSchedule(store).lastResult;
          // 扫描不完整时工作线程会先写入失败记录再抛出，避免同一次补跑重复记账。
          if (!(recorded?.trigger === 'schedule' && recorded.status === 'failed' &&
              (recorded.scheduledFor ?? null) === expectedFor && Date.parse(recorded.at) >= startedAfter)) {
            recordVersionScheduleOutcome(store, 'schedule', 'failed',
              error instanceof ApiError && error.code === 40901 ? '清理范围已变化，已推迟至下次' : '定时清理未完成',
              now, timing);
          }
        }
      } finally {
        for (const session of sessions) updatingVersions.delete(session.id);
      }
      scheduleVersionCleanup();
    }, wait).unref();
  }

  function scheduleStorageRetention(delay?: number) {
    clearTimeout(retentionTimer);
    retentionTimer = undefined;
    if (shutdown.signal.aborted) return;
    const policy = storageRetentionPolicy(store);
    if (!policy.autoEnabled ||
        !(policy.attachments.enabled || policy.exports.enabled || policy.totalMaxBytes > 0) ||
        !policy.nextRunAt) return;
    const due = Date.parse(policy.nextRunAt);
    if (!Number.isFinite(due)) {
      recordStorageRetentionRun(store, 'schedule', 'failed', { message: '自动清理计划时间无效' });
      return scheduleStorageRetention();
    }
    const wait = delay ?? Math.max(1000, Math.min(2_147_000_000, due - Date.now()));
    retentionTimer = setTimeout(async () => {
      retentionTimer = undefined;
      const current = storageRetentionPolicy(store);
      if (shutdown.signal.aborted || !current.autoEnabled ||
          !(current.attachments.enabled || current.exports.enabled || current.totalMaxBytes > 0)) {
        return scheduleStorageRetention();
      }
      if (!current.nextRunAt || Date.now() < Date.parse(current.nextRunAt)) return scheduleStorageRetention();
      if (storageCleanupBusy()) return scheduleStorageRetention(60_000);
      storageCleanupPending = true;
      const startedAfter = Date.now();
      const trigger: 'schedule' | 'retry' =
        current.retryCount > 0 && current.retryScheduledFor ? 'retry' : 'schedule';
      try {
        await jobs.run({
          type: 'storageRetention',
          input: { action: 'run', trigger },
        }, shutdown.signal);
      } catch {
        if (!shutdown.signal.aborted) {
          const currentPolicy = storageRetentionPolicy(store);
          const recorded = currentPolicy.lastResult?.trigger === trigger &&
            currentPolicy.lastRunAt && Date.parse(currentPolicy.lastRunAt) >= startedAfter;
          if (!recorded) {
            recordStorageRetentionRun(store, trigger, 'failed', { message: '文件保留策略执行未完成' });
          }
        }
      } finally {
        storageCleanupPending = false;
      }
      scheduleStorageRetention();
    }, wait).unref();
  }
  const token = randomBytes(32).toString('base64url');
  const started = Date.now();

  /** 会话或其所属工作空间正在删除、或运行时正在关闭时拒绝继续使用该会话（不含活跃轮次/流水线限制）。 */
  function assertSessionNotDeleting(id: string, workspaceId: string) {
    if (updatingVersions.has(id)) throw new ApiError(40901, '正在更新历史版本，请稍后重试');
    if (shutdown.signal.aborted || deletingSessions.has(id) || deletingWorkspaces.has(workspaceId)) {
      throw new ApiError(40301, '会话、工作空间或运行时正在关闭');
    }
  }

  function assertSessionAvailable(id: string) {
    const { workspaceId } = store.session(id);
    assertSessionNotDeleting(id, workspaceId);
    if (pipeline.hasActiveRun(id) || dag?.hasActiveRun(id)) throw new ApiError(40301, '该会话已有活跃编排');
  }

  /** 仅清理运行时目录下属于该会话的快照备份、导出与任务长输出文件。 */
  function removeSessionFiles(id: string) {
    if (!isPortablePathSegment(id)) return;
    for (const kind of SESSION_RUNTIME_DIRS) {
      try {
        const directory = workspacePath(home, join(kind, id), true);
        if (fileInfo(directory)?.isDirectory()) rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        // 跳过不安全或无法访问的目录并记录中文告警，继续清理其他目录并在下次启动补清。
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[creaone] 清理会话 ${id} 的运行时目录 ${kind} 失败（将在下次启动补清）：${message}`);
      }
    }
  }

  async function forgetSession(id: string) {
    streams.forget(id);
    externalFileGrants.revokeSession(id);
    for (const [token, ticket] of previewTickets) {
      if (ticket.sessionId === id) previewTickets.delete(token);
    }
    // 数据库删除成功后，仅清理运行时目录下属于该会话的文件。
    removeSessionFiles(id);
    try {
      attachments.removeSession(id);
    } catch {
      // 附件清理失败时仍完成会话删除。
    }
    await browser.closeSession(id);
    // 会话删除后它的桌面授权、帧与待审批一起失效；停机无法确认时仍保留隔离。
    await desktop.releaseSession(id);
  }

  /** 上下文窗口手动覆盖更新后，重算匹配会话的遥测统计并实时推送 turn_metrics */
  function syncContextWindowSessions(item: ModelContextWindowItem) {
    let provider;
    try {
      provider = store.provider(item.providerId);
    } catch {
      return;
    }
    for (const session of store.sessions()) {
      if ((session.activeHarness ?? NATIVE_HARNESS) !== NATIVE_HARNESS) continue;
      if (agent.isActive(session.id) || pipeline.hasActiveRun(session.id) || dag?.hasActiveRun(session.id)) continue;
      const providerId = store.sessionProvider(session.id);
      if (providerId ? providerId !== provider.id : !provider.isDefault) continue;
      const modelId = session.activeModel || provider.models[0] || '';
      if (!modelId || (item.modelId !== '*' && modelId !== item.modelId)) continue;
      const resolution = models.resolveContextWindow({ id: modelId, provider });
      const stats: SessionStats = {
        ...session.stats,
        contextWindow: resolution.tokens,
        contextWindowSource: resolution.source,
        ...(resolution.effectiveInputLimit !== undefined
          ? { contextInputLimit: resolution.effectiveInputLimit } : {}),
      };
      store.updateSessionStats(session.id, stats);
      const turnId = resolveSessionCostTurnId(session.id) ?? '';
      const statsWithCost = attachSessionCostStats(session.id, stats, turnId || undefined);
      publishAll('turn_metrics', { sessionId: session.id, turnId, stats: statsWithCost });
    }
  }

  let listeningPort = 0;
  let lastVerifiedUpdateAsset: { url: string; fileName: string; sha256?: string } | null = null;
  const configuredUpdateFeed = () => process.env.CREAONE_UPDATE_FEED_URL ?? store.updateConfig().feedUrl;
  const pendingUpdateChecks = new Map<string, Promise<UpdateCheckResult>>();
  let updateFeedGeneration = 0;
  const checkAppUpdate = (override?: string): Promise<UpdateCheckResult> => {
    const url = override ?? configuredUpdateFeed();
    const generation = updateFeedGeneration;
    const key = JSON.stringify([generation, url]);
    const existing = pendingUpdateChecks.get(key);
    if (existing) return existing;
    const pending = checkUpdate(url, version, shutdown.signal, updateFetch, {
      appPath, requireSignature: requireUpdateSignature, publicKeyPem: updatePublicKeyPem,
      allowEnvKeyOverride: !requireUpdateSignature,
    }).then(result => {
      if (shutdown.signal.aborted || generation !== updateFeedGeneration) {
        throw new ApiError(40901, '更新源已变更，请重新检查');
      }
      lastVerifiedUpdateAsset = result.download;
      if (url === configuredUpdateFeed()) {
        store.saveUpdateCheckTime(url, Date.parse(result.checkedAt));
        onUpdateChecked?.(result);
      }
      return result;
    }).finally(() => pendingUpdateChecks.delete(key));
    pendingUpdateChecks.set(key, pending);
    return pending;
  };


  async function route(req: IncomingMessage, res: ServerResponse) {
    if (!isLoopbackHostHeader(req.headers.host, listeningPort)) {
      throw new ApiError(40301, '不允许的请求主机头');
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method;
    const origin = req.headers.origin;
    if (origin) {
      if (!allowOrigin(origin)) throw new ApiError(40301, '不允许该请求来源');
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    // 附件路径保留原始编码，避免 URL 解析器提前消去点段。
    const rawPath = req.url?.split('?', 1)[0] ?? '';
    const pathname = /^\/api\/v1\/sessions\/[^/]+\/attachments(?:\/|$)/u.test(rawPath) ? rawPath : url.pathname;
    if (!pathname.startsWith(prefix + '/')) throw new ApiError(40401, '接口不存在');
    let parts: string[];
    try {
      parts = pathname.slice(prefix.length + 1).split('/').map(part => decodeURIComponent(part));
    } catch {
      throw badRequest();
    }
    const [resource, id, action, nested, operation] = parts;
    const count = parts.length;
    const healthy = method === 'GET' && resource === 'health' && count === 1;
    const compact = url.searchParams.get('view') === 'compact';
    const streaming = method === 'GET' && resource === 'sessions' && count === 3 && action === 'stream';
    const attachmentPreview = method === 'GET' && resource === 'sessions' && count === 4 && action === 'attachments';
    const deliverablePreview = (method === 'GET' || method === 'HEAD') &&
      resource === 'sessions' && count === 3 && action === 'deliverable';
    const previewTicket = (method === 'GET' || method === 'HEAD') && resource === 'previews' && count === 2;
    const ticketRecord = previewTicket && id ? previewTickets.get(id) : undefined;
    const ticketValid = Boolean(ticketRecord && ticketRecord.expiresAt > Date.now());
    if (method === 'OPTIONS' && origin && req.headers['access-control-request-method']) {
      // 禁止对 Origin: null 反射 Private-Network 授权，避免恶意 sandbox iframe 绕过隔离。
      if (origin !== 'null' && req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Last-Event-ID', 'Access-Control-Max-Age': '600' });
      res.end();
      return;
    }
    const auth = /^Bearer (\S+)$/iu.exec(req.headers.authorization ?? '')?.[1];
    if (!healthy && !validToken(token, auth) && !ticketValid) {
      throw new ApiError(40100, '运行时令牌无效');
    }
    if (healthy) return send(res, { status: 'ok', version, uptimeSec: Math.floor((Date.now() - started) / 1000) });
    if (shutdown.signal.aborted) throw new ApiError(50001, '运行时正在关闭');
    if (previewTicket && id) {
      if (!ticketRecord) throw new ApiError(40100, '预览票据无效或已失效');
      if (!ticketValid) {
        previewTickets.delete(id);
        throw new ApiError(40100, '预览票据已过期，请重新打开预览');
      }
      const { sessionId, resource: target } = ticketRecord;
      store.session(sessionId);
      if (target.kind === 'attachment') {
        const meta = attachments.readMeta(sessionId, target.attachmentId);
        if (meta.kind !== 'image') throw new ApiError(40001, '仅支持预览图片附件');
        const bytes = attachments.readBytes(sessionId, target.attachmentId, meta);
        res.writeHead(200, {
          'Content-Type': meta.mime, 'Content-Length': bytes.length,
          'Cache-Control': 'private, max-age=' + Math.max(0, Math.floor((ticketRecord.expiresAt - Date.now()) / 1000)),
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : bytes);
        return;
      }
      const file = target.kind === 'external_deliverable'
        ? externalFileGrants.resolveByGrantId(store, home, sessionId, target.grantId)
        : await resolveDeliverableWithJobs(store, home, sessionId, target.path, jobs);
      const mime = deliverableVideoMime(file.target);
      if (!mime) throw new ApiError(40001, '仅支持在应用内预览视频文件');
      return serveDeliverableVideo(req, res, file, mime, target.revision);
    }

    if (compacting && method !== 'GET') throw new ApiError(40901, '数据库正在整理，请稍后重试');
    if (await handleStorageRoutes({
      req, res, method, resource, id, action, count,
      store, jobs, orchestrator, pipeline, dag, updatingVersions,
      getCompacting: () => compacting,
      setCompacting: value => { compacting = value; },
      getStorageCleanupPending: () => storageCleanupPending,
      setStorageCleanupPending: value => { storageCleanupPending = value; },
      getMutations: () => mutations,
      storageCleanupExclusive, storageWorkBusy,
      isSessionActive: sessionId => agent.isActive(sessionId),
      scheduleStorageRetention,
    })) return;

    if (await handleActivityWorkspaceRoutes({
      req, res, url, method, resource, id, action, nested, count,
      store, writer, gate, taskUsage, pipeline, dag, projectActionExecutor,
      shutdownSignal: shutdown.signal,
      deletingWorkspaces, deletingSessions, updatingVersions,
      isSessionActive: sessionId => agent.isActive(sessionId),
      forgetAgentSessions: (sessionIds, onDelete) => agent.forget(sessionIds, onDelete),
      forgetSession,
    })) return;

    if (personalAssistant && await handlePersonalAssistantRoutes({
      req, res, url, method, resource, id, action, nested, count, assistant: personalAssistant,
    })) return;

    if (projectControl && await handleProjectControlRoutes({
      req, res, url, method, resource, id, action, nested, operation, count, projectControl,
    })) return;

    if (resource === 'sessions' && id && count === 3 && action === 'new-task' && method === 'POST') {
      store.session(id);
      send(res, {
        ok: true,
        sessionId: id,
        ...taskBudgetLedger.startNewSessionTask(id),
      });
      return;
    }

    if (resource === 'task-budgets' && id && count === 2 && method === 'GET') {
      const logicalTaskId = decodeURIComponent(id);
      const costConfig = store.costDisplayConfig();
      const rateStatus = exchangeRates.getStatus(costConfig);
      const snapshot = taskBudgetLedger.snapshot(logicalTaskId, {
        targetCurrency: costConfig.displayCurrency,
        fallbackRates: rateStatus.rates,
      });
      if (!snapshot) throw new ApiError(40401, '未找到对应的任务预算账本');
      send(res, snapshot);
      return;
    }

    if (resource === 'task-budgets' && id && count === 3) {
      const logicalTaskId = decodeURIComponent(id);
      if (action === 'diagnostics' && method === 'GET') {
        const report = taskBudgetLedger.exportDiagnostics(logicalTaskId, version);
        if (!report) throw new ApiError(40401, '未找到对应的任务用量诊断记录');
        send(res, report);
        return;
      }
    }

    if (await handleOrchestrationRoutes({
      req, res, url, method, resource, id, action, nested, operation, count,
      store, writer, pipeline, dag, dagTriggersInFlight, enqueueDag,
    })) return;

    if (await handleHarnessesRoutes({
      req, res, url, method, resource, id, action, count,
      store, writer, host, registry, externalSessions, orchestrator, pipeline, dag,
      shutdownSignal: shutdown.signal,
      acpAdapter,
      diagnostics,
      isHarnessActive: harnessId => agent.isHarnessActive(harnessId),
    })) return;

    if (await handleSessionsRoutes({
      req, res, url, parts, method, resource, id, action, nested, operation, count,
      compact, streaming, attachmentPreview, deliverablePreview, maxAttachmentBodyBytes,
      home, store, writer, jobs, snapshots, attachments, browser, streams, gate, desktop, taskUsage, taskBudgetLedger,
      enrichSessionCost, attachSessionCostStats,
      externalSessions, queues, turnInputOperations, turnInput, orchestrator, pipeline, dag, agent,
      deletingWorkspaces, deletingSessions, updatingVersions, shutdownSignal: shutdown.signal,
      getMutations: () => mutations,
      isSessionActive: sessionId => agent.isActive(sessionId),
      publishAll, isLargePreview, issuePreviewTicket, warmFileSources, forgetSession, enqueueDag,
      assertSessionAvailable, assertSessionNotDeleting, queryDatabase, scheduleVersionCleanup,
      host: undefined,
    })) return;

    if (await handleSystemRoutes({
      req, res, method, resource, id, action, count,
      store, writer, agent, browser, checkAppUpdate,
      fastsh,
      diagnostics,
      exchangeRates,
      onUpdateConfigChanged: feedChanged => {
        if (feedChanged) {
          updateFeedGeneration++;
          lastVerifiedUpdateAsset = null;
          store.clearUpdateCheckTime();
          onUpdateChecked?.(null);
        }
        onUpdateConfigChanged?.();
      },
      disableBackgroundSummaries: () => loop.disableBackgroundSummaries(),
    })) return;

    if (await handleModelsRoutes({
      req, res, url, method, resource, id, action, count,
      store, host, models, sharedModels, magpie,
      shutdownSignal: shutdown.signal,
      syncContextWindowSessions,
    })) return;

    if (await handleComposerRoutes({
      req, res, url, method, resource, id, count,
      store, host, models, sharedModels,
      shutdownSignal: shutdown.signal,
    })) return;

    if (method === 'GET' && resource === 'mcp' && id === 'stream' && count === 2) {
      streams.connect('', res);
      return;
    }
    if (await handleComputerUseRoutes({ req, res, method, resource, id, action, nested, count, desktop, store })) return;
    if (await handleIdeaRoutes({ req, res, method, resource, id, count, idea })) return;
    if (await handleExtensionsRoutes({
      req, res, url, method, resource, id, action, count,
      store, writer, host, mcp, idea, plugins, maxPluginBodyBytes,
      shutdownSignal: shutdown.signal,
    })) return;

    throw new ApiError(40401, '接口不存在');
  }

  const requests = new Set<Promise<void>>();
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    const mutating = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
    if (mutating) mutations++;
    const task = route(req, res).catch(error => {
      if (res.headersSent) res.destroy();
      else send(res, null, apiError(error));
    }).finally(() => {
      if (mutating) mutations--;
      requests.delete(task);
    });
    requests.add(task);
  });
  try {
    snapshots.recover();
    await orchestrator.recoverInterruptedTasks();
    // 停止当前轮并发送：重启前没有提交的操作转为待核对，不自动补发；终态记录按保留期清理。
    turnInputOperations.recoverInterrupted();
    turnInputOperations.prune();
    store.pruneUtilityUsageLogs();
    store.recoverInterruptedWorkflowRuns();
    pipeline.recoverWorkflowChatDeliveries();
    dag.recoverInterrupted();
    store.recoverInterruptedApprovals();
    // 先对账 sending 交接孤儿，再把未完成轮次记为中断，避免孤儿永久卡在 sending。
    store.recoverSendingHandoffSelections();
    store.recoverInterruptedTurns();
    await orchestratorMcp.start();
    await idea.initialize();
    // 全部恢复（中断轮次/审批/交接对账）完成后、listen 前分级恢复队列：
    // 只有无中断证据的普通消息队列自动继续，其余保持 restart 人工确认。
    queues.resumeAfterRestart();
    await listenLoopback(server, port);
    listeningPort = (server.address() as AddressInfo).port;
    scheduleIndex();
    scheduleVersionCleanup();
    scheduleStorageRetention();
    mcp.scheduleDiscovery();
  } catch (error) {
    const cachesClosed = closeRuntimeCacheServices(startup.caches);
    island.close();
    shutdown.abort();
    personalAssistant?.dispose();
    projectControl?.dispose();
    clearTimeout(indexTimer);
    clearTimeout(storageTimer);
    clearTimeout(retentionTimer);
    clearTimeout(harnessUpdateTimer);
    sourceWarmup?.abort();
    streams.close();
    dag?.close();
    server.closeAllConnections();
    const serverClosed = new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([
      pipeline.close().catch(() => undefined).then(() => agent.close()),
      personalAssistant?.close(),
      idea.close(),
      magpie.close(),
      orchestratorMcp.close(),
      mcp.close(),
      browser.close(),
      desktop.close(),
      modelRelay.close(),
      serverClosed,
      cachesClosed,
    ]);
    await Promise.allSettled([writer.close(), jobs.close()]);
    try {
      store.close();
    } catch {
      // 启动错误是最终结果；回收阶段不能覆盖原始失败原因。
    }
    startup.handled = true;
    throw error;
  }

  let closing: Promise<void> | undefined;
  const pendingApprovalTargets = () => [
    ...gate.listPending().map(row => ({ approvalId: row.approvalId, sessionId: row.sessionId })),
    ...(dag?.pendingApprovalTargets() ?? []),
  ];
  return {
    config: { baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + prefix, token },
    desktopConfig: () => store.desktopConfig(),
    updateCheckPreferences: () => ({
      enabled: store.updateConfig().autoCheckOnStartup,
      lastCheckedAt: store.updateCheckTime(configuredUpdateFeed()),
    }),
    checkAppUpdate,
    pendingApprovalIds: () => pendingApprovalTargets().map(row => row.approvalId),
    pendingApprovalTargets,
    verifyUpdateAsset(asset) {
      if (!lastVerifiedUpdateAsset) return false;
      return asset.url === lastVerifiedUpdateAsset.url &&
        asset.fileName === lastVerifiedUpdateAsset.fileName &&
        (lastVerifiedUpdateAsset.sha256
          ? asset.sha256 === lastVerifiedUpdateAsset.sha256
          : asset.sha256 === undefined);
    },
    subscribeActivity(listener) {
      activityListeners.add(listener);
      return () => { activityListeners.delete(listener); };
    },
    async saveVersionAs(sid, path, version, digest, destination) {
      const saved = await jobs.run({ type: 'versionBytes', sessionId: sid, path, version }) as { target: string; bytes: Uint8Array };
      const { workspaceId } = store.session(sid);
      assertSessionNotDeleting(sid, workspaceId);
      const root = store.workspace(workspaceId).rootPath;
      const bytes = Buffer.from(saved.bytes);
      if (sessionFileTarget(root, home, sid, path) !== saved.target || hash({ bytes, mode: 0 }) !== digest) {
        throw new ApiError(40901, '历史副本已变化，请重新选择');
      }
      if (!isAbsolute(destination) || extname(saved.target).toLowerCase() !== extname(destination).toLowerCase() ||
          destination.split(/[\\/]/u).some(part => /^\.git$/iu.test(part))) {
        throw new ApiError(40301, '请选择普通文件路径并保留原扩展名');
      }
      const checked = () => resolveHostPath(null, destination, {
        protectedHome: home, allowMissing: true, allowOutside: true, rejectLinks: true,
      }).target;
      const target = checked();
      if (fileInfo(target)) throw new ApiError(40901, '所选文件已存在，请更换文件名');
      replaceFile(target, { bytes, mode: 0o600 }, () => {
        if (checked() !== target) throw new ApiError(40901, '目标目录已变化');
      }, { exclusive: true });
    },
    async saveDiffAs(sid, path, version, versionHash, currentHash, destination, base, sheet, query, fields, kinds) {
      const { workspaceId } = store.session(sid);
      assertSessionNotDeleting(sid, workspaceId);
      const result = await jobs.run({
        type: 'diffCsv', sessionId: sid, path, version, versionHash, currentHash,
        ...(base ? { base } : {}), ...(sheet ? { sheet } : {}),
        ...(query ? { query } : {}), ...(fields?.length ? { fields } : {}),
        ...(kinds?.length ? { kinds } : {}),
      }) as { csv: string; truncated: boolean; rows: number };
      assertSessionNotDeleting(sid, workspaceId);
      if (!isAbsolute(destination) || extname(destination).toLowerCase() !== '.csv' ||
          destination.split(/[\\/]/u).some(part => /^\.git$/iu.test(part))) {
        throw new ApiError(40301, '请选择普通 CSV 文件路径');
      }
      const checked = () => resolveHostPath(null, destination, {
        protectedHome: home, allowMissing: true, allowOutside: true, rejectLinks: true,
      }).target;
      const target = checked();
      if (fileInfo(target)) throw new ApiError(40901, '所选文件已存在，请更换文件名');
      replaceFile(target, { bytes: Buffer.from(result.csv, 'utf8'), mode: 0o600 }, () => {
        if (checked() !== target) throw new ApiError(40901, '目标目录已变化');
      }, { exclusive: true });
      return { truncated: result.truncated, rows: result.rows };
    },
    async saveWorkbookFilters(destination, presets) {
      if (!isAbsolute(destination) || extname(destination).toLowerCase() !== '.json' ||
          destination.split(/[\\/]/u).some(part => /^\.git$/iu.test(part))) {
        throw new ApiError(40301, '请选择普通 JSON 文件路径');
      }
      let bundle: string;
      try {
        bundle = encodeWorkbookFilterBundle(presets as WorkbookFilterPortable[]);
      } catch (error) {
        throw new ApiError(40001, error instanceof Error ? error.message : '筛选预设内容无效');
      }
      const count = (presets as WorkbookFilterPortable[]).length;
      const checked = () => resolveHostPath(null, destination, {
        protectedHome: home, allowMissing: true, allowOutside: true, rejectLinks: true,
      }).target;
      const target = checked();
      replaceFile(target, { bytes: Buffer.from(bundle, 'utf8'), mode: 0o600 }, () => {
        if (checked() !== target) throw new ApiError(40901, '目标目录已变化');
      });
      return { count };
    },
    async readWorkbookFilters(source) {
      if (!isAbsolute(source) || extname(source).toLowerCase() !== '.json') {
        throw new ApiError(40301, '请选择筛选预设 JSON 文件');
      }
      const target = resolveHostPath(null, source, {
        protectedHome: home, allowMissing: false, allowOutside: true, rejectLinks: true,
      }).target;
      const stat = fileInfo(target);
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) {
        throw new ApiError(40301, '筛选预设文件无效或超过 64 KiB');
      }
      let raw: string;
      try {
        raw = readFileSync(target, 'utf8');
      } catch {
        throw new ApiError(40301, '无法读取筛选预设文件');
      }
      try {
        return decodeWorkbookFilterBundle(raw);
      } catch (error) {
        throw new ApiError(40001, error instanceof Error ? error.message : '筛选预设文件无效');
      }
    },
    resolveStorageEntry(area, path) {
      if ((area !== 'attachments' && area !== 'exports') || !path || path.length > 4096) {
        throw new ApiError(40001, '无效的存储文件路径');
      }
      const target = workspacePath(join(home, area), path, false);
      const stat = fileInfo(target);
      if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        throw new ApiError(40301, '存储文件已变化或无法安全定位');
      }
      return target;
    },
    deliverable: async (sessionId, path, context) => {
      if (context?.grantId) {
        return externalFileGrants.resolveByGrantId(store, home, sessionId, context.grantId);
      }
      try {
        return await resolveDeliverableWithJobs(store, home, sessionId, path, jobs, context);
      } catch (error) {
        if (error instanceof DeliverableError && error.deliverableReason === 'needs_selection' && error.resolvedPath) {
          const granted = externalFileGrants.resolveByPath(store, home, sessionId, error.resolvedPath);
          if (granted) return granted;
          if (isSessionReferencedExternalFile(store, sessionId, error.resolvedPath, context)) {
            return externalFileGrants.authorize(store, home, {
              sessionId,
              expectedWorkspaceId: store.session(sessionId).workspaceId,
              selectedPath: error.resolvedPath,
              expectedPath: error.resolvedPath,
            });
          }
        }
        throw error;
      }
    },
    authorizeExternalDeliverable: async (sessionId, expectedWorkspaceId, selectedPath, expectedPath) =>
      externalFileGrants.authorize(store, home, { sessionId, expectedWorkspaceId, selectedPath, expectedPath }),
    revokeExternalDeliverable: (sessionId, grantId) => externalFileGrants.revoke(sessionId, grantId),
    close() {
      closing ??= (async () => {
        const cachesClosed = closeRuntimeCacheServices(startup.caches);
        island.close();
        shutdown.abort();
        for (const [turnId, waiter] of watchTurnWaiters) {
          clearTimeout(waiter.timer);
          watchTurnWaiters.delete(turnId);
          waiter.resolve({ type: 'aborted', data: { message: '运行时关闭' }, text: waiter.text });
        }
        personalAssistant?.dispose();
        projectControl?.dispose();
        clearTimeout(indexTimer);
        clearTimeout(storageTimer);
        clearTimeout(retentionTimer);
        clearTimeout(harnessUpdateTimer);
        pendingUpdatedHarnesses.clear();
        sourceWarmup?.abort();
        streams.close();
        externalFileGrants.revokeAll();
        previewTickets.clear();
        activityListeners.clear();
        const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        let closeFailure: { error: unknown } | undefined;
        try {
          dag?.close();
          await Promise.allSettled([
            personalAssistant?.close(),
            idea.close(),
            magpie.close(),
            pipeline.close().then(() => agent.close()),
            orchestratorMcp.close(),
            mcp.close(),
            browser.close(),
            desktop.close(),
            modelRelay.close(),
            ...requests,
          ]);
          await closed;
        } catch (error) {
          closeFailure = { error };
        }
        try {
          await cachesClosed;
        } catch (error) {
          closeFailure ??= { error };
        }
        try {
          await writer.close();
        } catch (error) {
          closeFailure ??= { error };
        }
        try {
          await jobs.close();
        } catch (error) {
          closeFailure ??= { error };
        }
        try {
          store.close();
        } catch (error) {
          closeFailure ??= { error };
        }
        if (closeFailure) throw closeFailure.error;
      })();
      return closing;
    },
  };
}
