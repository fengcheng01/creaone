import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import { TaskResultTracker } from './activity-results.ts';
import { DagWorkflowEngine } from './workflow-dag-engine.ts';
import type { TaskResultSignal } from './activity-results.ts';
import { resolveDeliverableWithJobs } from './deliverables.ts';
import { isLoopbackHostHeader, listenLoopback } from '../platform/loopback.ts';
import { dataHome, fileInfo, hostHomeDirectory, isPortablePathSegment, resolveHostPath, sessionFileTarget, workspacePath } from '../platform/paths.ts';
import {
  agentConfigPatchSchema, agentModelConnectionSchema, agentModelConnectionTestSchema, browserActSchema, browserObserveSchema, browserOpenSchema, browserResolveSchema, browserVisibilitySchema,
  checkWorkspaceProjectActionsSchema, createAcpHarnessSchema, createWorkflowGraphSchema, desktopConfigPatchSchema, draftSubmitSchema, emptyBodySchema, mergeTaskSchema,
  externalSessionHarnessSchema,
  previewTicketsSchema, revertCheckpointSchema, saveWorkspaceProjectActionsSchema, setModelContextWindowSchema,
  maxAttachmentFileBytes, NATIVE_HARNESS, orchestrationPreflightSchema, orchestrationProfilePatchSchema, sceneCreateSchema, sceneUpdateSchema, schemas, switchSessionHarnessSchema,
  updateCheckSchema, updateHarnessConfigSchema, updatePatchSchema, updateWorkflowGraphSchema, VERSION,
  workflowApproveSchema, workflowContinueSchema, workflowRetryStageSchema, workflowStartSchema, zipBytesLimit,
} from '../shared/contract.ts';
import type {
  ApiResponse, ArtifactPreview, CreateAcpHarnessInput, DeleteAcpHarnessResult, DesktopConfig, HarnessInstallResponse, HostBridge, ModelContextWindowItem, PreviewResource, Publish, RuntimeConfig,
  SessionStats, StreamEvents, VersionDiffCellChange, VersionDiffExportField, WorkbookFilterPortable,
} from '../shared/contract.ts';
import {
  TASK_HISTORY_QUERY_MAX, isTaskHistoryIssue, isTaskHistoryRange, isTaskHistoryStatus, normalizeTaskHistoryQuery,
  parseTaskHistoryCursor
} from '../../common/task-history.ts';
import { deliverableFileRevision, deliverableVideoMime } from '../../common/deliverable.ts';
import { decodeWorkbookFilterBundle, encodeWorkbookFilterBundle } from '../../common/workbook-filters.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import {
  dagDecisionSchema, dagModuleSchema, dagRolePresetSchema, dagTriggerCheckSchema, dagWorkflowDraftSchema,
  dagWorkflowSchema, startDagWorkflowSchema,
} from '../shared/workflow-dag.ts';
import type { DatabaseJob } from '../storage/database-jobs.ts';
import { DatabaseJobs, LARGE_PREVIEW_BYTES } from '../storage/database-jobs.ts';
import { cachedTableExport } from '../storage/artifact-blocks.ts';
import { diffDetail, fileSummaries, tableDetail, toolDetail } from '../storage/artifact-view.ts';
import { publicAgentTask, Store } from '../storage/db.ts';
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
import { exportExcelToWorkspace, exportWordToWorkspace, officeExportName } from '../tools/office-tools.ts';
import { PluginLoader, syncTeamBundle } from '../tools/plugin-loader.ts';
import {
  checkProjectActionsEnvironment, detectHostJavaAndMaven, projectActionPresets, validateProjectActionModule,
} from '../tools/project-actions.ts';
import type { ProjectActionExecutor } from '../tools/project-actions.ts';
import { scanSkills } from '../tools/skill-scanner.ts';
import { TaskUsageTracker } from './task-usage.ts';
import { MessageQueues } from './message-queue.ts';
import { GuidanceTracker, TurnInputCoordinator } from './turn-input.ts';
import { startLocalModelRelay } from './local-model-relay.ts';
import { AgentLoop } from './agent-loop.ts';
import { AttachmentStore } from './attachments.ts';
import { BrowserManager } from './browser-manager.ts';
import { EventStreams } from './event-stream.ts';
import { ExternalSessions } from './external-sessions.ts';
import { AcpAdapter, ACP_HARNESS_PRESETS, createBuiltinAcpHarnesses } from './harnesses/acp-adapter.ts';
import { ClaudeCodeAdapter } from './harnesses/claude-code-adapter.ts';
import { PiAdapter } from './harnesses/pi-adapter.ts';
import { CodexAdapter } from './harnesses/codex-adapter.ts';
import { NativeAdapter } from './harnesses/native-adapter.ts';
import { HarnessRegistry } from './harnesses/registry.ts';
import { checkHarnessUpdates, upgradeHarness } from './harnesses/updates.ts';
import { installHarness } from './harnesses/install.ts';
import { SessionRouter } from './harnesses/session-router.ts';
import type { HarnessAdapter } from './harnesses/types.ts';
import { IslandBridge } from './island-bridge.ts';
import { MagpieStatusMonitor, syncToStore } from './magpie.ts';
import { Models, publicProvider } from './models.ts';
import { OrchestratorEngine, summarizeToolAction } from './orchestrator.ts';
import { OrchestratorMcpServer } from './orchestrator-mcp.ts';
import { SessionHostTools } from './session-host-tools.ts';
import { persistentPermissionGate } from './permission-gate.ts';
import { SessionTitleService } from './session-title.ts';
import { SharedModelRouter } from './shared-model-router.ts';
import { checkUpdate } from './updater.ts';
import type { UpdateFetcher } from './updater.ts';
import { ORCHESTRATION_PRESETS, WorkflowPipelineEngine } from './workflow-pipeline.ts';

const prefix = '/api/v1';
const maxBodyBytes = 4 * 1024 * 1024;
const maxPluginBodyBytes = Math.ceil(zipBytesLimit / 3) * 4 + 8192;
const maxAttachmentBodyBytes = Math.ceil(maxAttachmentFileBytes / 3) * 4 + 8192;
const badRequest = () => new ApiError(40001, '请求参数不符合接口要求');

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
}

export interface Runtime {
  config: RuntimeConfig;
  /** 桌面宿主启动时据此注册全局唤起快捷键。 */
  desktopConfig(): DesktopConfig;
  /** 轻量返回当前待审批 ID，供托盘隐藏期间去重提醒，不查询数据库。 */
  pendingApprovalIds(): string[];
  /** 返回待审批的会话目标，供桌面通知点击后直达原审批卡片。 */
  pendingApprovalTargets(): Array<{ approvalId: string; sessionId: string }>;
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
  deliverable(sessionId: string, path: string): ReturnType<typeof resolveDeliverableWithJobs>;
  close(): Promise<void>;
}

export interface ActivityChange {
  approvalsChanged: boolean;
  taskResult?: TaskResultSignal;
}

function send(res: ServerResponse, data: unknown, error?: ApiError, status = error?.status ?? 200) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  const response: ApiResponse<unknown> = {
    code: error?.code ?? 0, message: error?.message ?? 'ok', data: data ?? null,
    ...(error?.reason ? { reason: error.reason } : {}),
  };
  res.end(JSON.stringify(response));
}

async function readBody<T extends z.ZodType>(req: IncomingMessage, schema: T, limit = maxBodyBytes): Promise<z.output<T>> {
  let total = 0;
  const chunks: Buffer[] = [];
  // 适度超限时排空并丢弃剩余字节以返回结构化错误；超过 2 倍上限直接断开避免无限排空。
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > limit * 2) {
      req.destroy();
      throw new ApiError(40001, '请求体过大');
    }
    if (total <= limit) chunks.push(chunk);
  }
  if (total > limit) throw new ApiError(40001, '请求体过大');
  let body: unknown = {};
  if (total) {
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw badRequest();
    }
  }
  const result = schema.safeParse(body);
  if (!result.success) throw badRequest();
  return result.data;
}

function allowOrigin(origin: string) {
  if (origin === 'null') return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.origin === origin;
  } catch {
    return false;
  }
}

function validToken(token: string, supplied: string | null | undefined) {
  if (!supplied || token.length !== supplied.length) return false;
  const expected = Buffer.from(token);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header.trim());
  if (!match || size <= 0) return 'invalid';
  const [, first, last] = match;
  if (!first && !last) return 'invalid';
  if (!first) {
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'invalid';
  if (!last) return { start, end: size - 1 };
  const requestedEnd = Number(last);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return 'invalid';
  return { start, end: Math.min(requestedEnd, size - 1) };
}

async function serveDeliverableVideo(
  req: IncomingMessage,
  res: ServerResponse,
  file: Awaited<ReturnType<typeof resolveDeliverableWithJobs>>,
  mime: string,
  revision: string | null,
) {
  if (!revision || revision.length > 512) throw new ApiError(40001, '视频文件地址缺少有效版本，请重新打开文件');
  if (revision !== deliverableFileRevision(file.stat)) throw new ApiError(40901, '视频文件已变动，请重新获取预览');
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file.target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new ApiError(40401, '文件不存在或已移动');
    if (code === 'ELOOP') throw new ApiError(40301, '文件路径未授权或越界');
    throw error;
  }
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 ||
        current.dev !== file.stat.dev || current.ino !== file.stat.ino ||
        current.size !== file.stat.size || current.mtimeMs !== file.stat.mtimeMs) {
      throw new ApiError(40901, '文件已变动，请重新打开');
    }
    if (revision !== deliverableFileRevision(current)) throw new ApiError(40901, '视频文件已变动，请重新获取预览');
    const size = current.size;
    const range = parseByteRange(req.headers.range, size);
    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-cache',
      'Last-Modified': current.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff',
    };
    if (range === 'invalid') {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' });
      res.end();
      await handle.close();
      return;
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? (size > 0 ? size - 1 : 0);
    const length = size > 0 ? end - start + 1 : 0;
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'Content-Length': String(length),
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === 'HEAD' || length === 0) {
      await handle.close();
      res.end();
      return;
    }
    if (res.destroyed) {
      await handle.close();
      return;
    }
    const stream = handle.createReadStream({ start, end, autoClose: true });
    stream.on('error', () => {
      if (!res.destroyed) res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

function acpHarnessId(input: CreateAcpHarnessInput, registry: HarnessRegistry, reserved = new Set<string>()) {
  if (input.id) {
    if (registry.has(input.id) || reserved.has(input.id)) throw new ApiError(40901, '引擎标识已存在或曾被已删除的实例使用');
    return input.id;
  }
  const slug = input.name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');
  const base = slug.length >= 2 ? slug : input.presetId ?? (slug ? slug + '-agent' : 'agent');
  let id = 'acp-' + base.slice(0, 41);
  for (let index = 2; registry.has(id) || reserved.has(id); index++) {
    const suffix = '-' + index;
    id = 'acp-' + base.slice(0, 41 - suffix.length) + suffix;
  }
  return id;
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
export async function startRuntime({
  host, home = dataHome(), port = 0, appPath = process.cwd(), version = VERSION, projectActionExecutor, islandBridgePath,
  updateFetch,
  externalHarnesses,
}: RuntimeOptions): Promise<Runtime> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  home = realpathSync.native(home);
  externalHarnesses ??= [new ClaudeCodeAdapter(), new CodexAdapter(), new PiAdapter(home), ...createBuiltinAcpHarnesses()];
  const store = new Store(home);
  const modelRelay = await startLocalModelRelay();
  const models = new Models(store, host);
  const sharedModels = new SharedModelRouter(store, host, modelRelay, models);
  const jobs = new DatabaseJobs(home);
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
  const issuePreviewTicket = async (sessionId: string, resource: PreviewResource) => {
    const now = Date.now();
    for (const [token, ticket] of previewTickets) if (ticket.expiresAt <= now) previewTickets.delete(token);
    while (previewTickets.size >= 2_048) previewTickets.delete(previewTickets.keys().next().value!);
    if (resource.kind === 'attachment') {
      const meta = attachments.readMeta(sessionId, resource.attachmentId);
      if (meta.kind !== 'image') throw new ApiError(40001, '仅支持为图片附件签发预览票据');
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
  const emitActivity = (approvalsChanged = false, taskResult?: TaskResultSignal) => {
    for (const listener of activityListeners) {
      try { listener({ approvalsChanged, ...(taskResult ? { taskResult } : {}) }); } catch { /* 宿主订阅失败不影响运行时事件 */ }
    }
  };
  const publishAll: Publish = (type, data, replayTurnId, eventId) => {
    streams.publish(type, data, replayTurnId, eventId);
    if (activityEvents.has(type) || (type === 'tool_result' && 'ok' in data && data.ok === false)) {
      emitActivity(type === 'approval_required' || type === 'approval_resolved', taskResults.accept(type, data));
    }
  };
  const snapshots = new Snapshots(store, home);
  const checkpoints = new GitCheckpoints(store, home);
  const plugins = new PluginLoader(store, host, home, appPath);
  let mcp: McpManager;
  try {
    plugins.reload();
    mcp = new McpManager(store, host);
  } catch (error) {
    await Promise.allSettled([modelRelay.close(), jobs.close()]);
    store.close();
    throw error;
  }
  try {
    const sessions = new Set(store.sessions().map(session => session.id));
    attachments.sweep(30, id => sessions.has(id));
    // 删除会话时清理快照与导出目录是后来才补的：启动时清扫历史残留，只动会话已不存在的目录。
    for (const kind of ['snapshots', 'exports', 'version-content', 'pi-sessions']) {
      for (const name of subdirectories(join(home, kind))) {
        if (isPortablePathSegment(name) && !sessions.has(name)) removeSessionFiles(name);
      }
    }
  } catch {
    // 会话删除后的附件残留可在下次启动时继续清理。
  }
  const browser = new BrowserManager(store, streams.publish, host.browser);
  const island = new IslandBridge(islandBridgePath);
  const gate = persistentPermissionGate(store, (type, data) => {
    if (type === 'approval_required' && 'sessionId' in data) queues.pause(data.sessionId, '需要审批，处理后请手动继续');
    publishAll(type, data);
  }, pending => island.syncPendingApprovals(pending));
  const publishTurn: Publish = (type, data, replayTurnId, eventId) => {
    if ('sessionId' in data) {
      if (type === 'turn_completed' && 'finishReason' in data) {
        if (data.finishReason === 'aborted') queues.pause(data.sessionId, '上一轮已停止');
        else if (data.stepLimitReached) queues.pause(data.sessionId, '上一轮达到步数上限');
      } else if (type === 'turn_error' && !('recoverable' in data && data.recoverable)) {
        queues.pause(data.sessionId, '上一轮执行失败');
      } else if (type === 'tool_result' && 'ok' in data && !data.ok) {
        queues.pause(data.sessionId, '工具调用失败，请核对结果');
      }
    }
    // 内置轮次和外部引擎共用这里的运行事件。状态桥只接收结构化动作摘要。
    if ('turnId' in data && typeof data.turnId === 'string') {
      const { turnId } = data;
      if (type === 'turn_started' && 'harnessId' in data && 'sessionId' in data) {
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
    publishAll(type, data, replayTurnId, eventId);
    // 新轮开始后引导与停止并发送的能力随之变化，只通知界面重新查询。
    if (type === 'turn_started' && 'sessionId' in data) {
      turnInput.capabilitiesChanged(data.sessionId, 'turnId' in data ? data.turnId : undefined);
    }
  };
  const taskUsage = new TaskUsageTracker({ store, publish: publishAll });
  const loop = new AgentLoop(store, snapshots, models, publishTurn, mcp, browser, projectActionExecutor, gate, attachments, taskUsage,
    (id, turnId) => queues.takeInstruction(id, turnId));
  const native = new NativeAdapter(loop, store, models);
  const acpAdapter = ({ envCipher, ...config }: StoredAcpHarness) => new AcpAdapter({
    ...config, envKeys: Object.keys(envCipher).sort(),
    readEnv: () => Object.fromEntries(Object.entries(envCipher).map(([key, value]) => [key, host.decrypt(value)])),
  });
  const storedHarnessProbes = store.harnessProbes();
  // 自定义 ACP 实例排在内置引擎之后：正常情况下 id 由 acp- 前缀保证不冲突，
  // 历史上经 API 手动指定的内置 id（如 omp）以内置引擎为准，配置原样保留在库里，不静默迁移。
  const registry = new HarnessRegistry(
    [native, ...Object.values(store.customAcpHarnesses()).map(acpAdapter), ...externalHarnesses], id => store.harnessConfig(id) ?? {},
    {
      sharedModelReady: (id, config) => Boolean(config.sharedConnectionId && config.sharedModelId &&
        sharedModels.canUse(id, config.sharedConnectionId, config.sharedModelId)),
      probeCache: {
        get: id => storedHarnessProbes[id],
        set: (id, record) => {
          storedHarnessProbes[id] = record;
          store.saveHarnessProbes(storedHarnessProbes);
        },
        remove: id => {
          delete storedHarnessProbes[id];
          store.saveHarnessProbes(storedHarnessProbes);
        },
      },
    },
  );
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
  const titles = new SessionTitleService({ store, models, publish: publishTurn, signal: shutdown.signal });
  let dag: DagWorkflowEngine | undefined;
  const dagTriggersInFlight = new Set<string>();
  const orchestrator: OrchestratorEngine = new OrchestratorEngine({
    store, registry, checkpoints, gate, usage: taskUsage, publish: publishAll, home, island,
    sharedModels,
    ...(Number(process.env.CREAONE_WORKER_TIMEOUT_MS) > 0 ? { workerTimeoutMs: Number(process.env.CREAONE_WORKER_TIMEOUT_MS) } : {}),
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
  const sessionHostTools = new SessionHostTools({ store, snapshots, browser, gate, publish: publishAll });
  const orchestratorMcp = new OrchestratorMcpServer(
    orchestrator, context => agent.isMasterActive(context), sessionHostTools);
  const agent: SessionRouter = new SessionRouter({
    store, native, registry, checkpoints, snapshots, gate, publish: publishTurn, orchestrator, orchestratorMcp, attachments, titles,
    sharedModels,
    externalSessionContinuity: externalSessions,
    onSettled: id => advanceSession(id),
  });
  const pipeline = new WorkflowPipelineEngine({
    store, registry, orchestrator, publish: publishAll, island, titles, attachments, sharedModels,
    projectActionExecutor,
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
    store, orchestrator, publish: publishAll, projectActionExecutor,
    resolveModelBinding: (harnessId, node, sessionId) => sharedModels.resolveModelBinding(harnessId, {
      modelSource: node.modelSource,
      ...(node.sharedConnectionId ? { sharedConnectionId: node.sharedConnectionId } : {}),
      ...(node.modelId ? { modelId: node.modelId } : {}),
    }, harnessId === NATIVE_HARNESS && sessionId ? store.session(sessionId).activeModel : ''),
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
  const turnInputOperations = new TurnInputOperations(store);
  const guidance = new GuidanceTracker({
    operations: turnInputOperations, publish: publishAll, transaction: work => store.transaction(work),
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
    editDagPrompt: (runId, prompt) => { dag?.editQueuedPrompt(runId, prompt); },
    cancelQueuedDag: runId => { dag?.cancelQueued(runId); },
    priority: { pending: id => turnInput.hasPending(id), settle: id => { turnInput.advance(id); } },
    guidance,
  });
  const enqueueDag = async (
    sessionId: string,
    input: ReturnType<typeof startDagWorkflowSchema.parse>,
    beforeCommit?: (runId: string) => void,
  ) => {
    await dag!.assertRunnable(sessionId, input);
    const run = dag!.queue(sessionId, input, runId => {
      beforeCommit?.(runId);
      queues.addDag(sessionId, runId, {
        title: run.workflow.name, prompt: run.prompt, attachmentCount: 0,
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

  /** 仅清理运行时目录下属于该会话的快照备份与导出文件。 */
  function removeSessionFiles(id: string) {
    if (!isPortablePathSegment(id)) return;
    for (const kind of ['snapshots', 'exports', 'version-content', 'pi-sessions']) {
      try {
        const directory = workspacePath(home, join(kind, id), true);
        if (fileInfo(directory)?.isDirectory()) rmSync(directory, { recursive: true, force: true });
      } catch {
        // 跳过不安全或无法访问的目录，继续清理其他会话数据。
      }
    }
  }

  async function forgetSession(id: string) {
    streams.forget(id);
    // 数据库删除成功后，仅清理运行时目录下属于该会话的文件。
    removeSessionFiles(id);
    try {
      attachments.removeSession(id);
    } catch {
      // 附件清理失败时仍完成会话删除。
    }
    await browser.closeSession(id);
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
      const stats: SessionStats = { ...session.stats, contextWindow: resolution.tokens, contextWindowSource: resolution.source };
      store.updateSessionStats(session.id, stats);
      const turnId = agent.activeTurnId(session.id) ?? pipeline.activeTurnId(session.id) ??
        dag?.activeTurnId(session.id) ?? store.latestEventTurnId(session.id) ?? '';
      publishAll('turn_metrics', { sessionId: session.id, turnId, stats });
    }
  }

  let listeningPort = 0;
  let lastVerifiedUpdateAsset: { url: string; fileName: string; sha256?: string } | null = null;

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
      const file = await resolveDeliverableWithJobs(store, home, sessionId, target.path, jobs);
      const mime = deliverableVideoMime(file.target);
      if (!mime) throw new ApiError(40001, '仅支持在应用内预览视频文件');
      return serveDeliverableVideo(req, res, file, mime, target.revision);
    }

    if (compacting && method !== 'GET') throw new ApiError(40901, '数据库正在整理，请稍后重试');
    if (resource === 'app' && id === 'storage' && count === 2 && method === 'GET') {
      return send(res, await jobs.run({ type: 'stats' }));
    }
    if (resource === 'app' && id === 'storage' && count === 3 && action === 'overview' && method === 'GET') {
      if (storageCleanupPending || updatingVersions.size) throw new ApiError(40901, '正在更新存储记录，请稍后刷新');
      return send(res, await jobs.run({ type: 'storageOverview' }));
    }
    if (resource === 'app' && id === 'storage' && count === 3 && action === 'retention' && method === 'GET') {
      if (storageCleanupExclusive()) throw new ApiError(40901, '正在整理存储空间，请稍后刷新');
      return send(res, await jobs.run({ type: 'storageRetention', input: { action: 'preview' } }));
    }
    if (resource === 'app' && id === 'storage' && count === 3 && action === 'retention' && method === 'POST') {
      const input = await readBody(req, schemas.storageRetention);
      if (input.action === 'preview') {
        if (storageCleanupExclusive()) throw new ApiError(40901, '正在整理存储空间，请稍后重试');
        return send(res, await jobs.run({ type: 'storageRetention', input }));
      }
      if (mutations > 1 || storageCleanupExclusive() || storageWorkBusy()) {
        throw new ApiError(40901, '请等待当前任务或写入结束后再调整文件保留策略');
      }
      storageCleanupPending = true;
      try {
        return send(res, await jobs.run({ type: 'storageRetention', input }));
      } finally {
        storageCleanupPending = false;
        scheduleStorageRetention();
      }
    }
    if (resource === 'app' && id === 'storage' && count === 3 && action === 'delete' && method === 'POST') {
      const input = await readBody(req, schemas.storageDelete);
      if (mutations > 1 || storageCleanupExclusive() || storageWorkBusy()) {
        throw new ApiError(40901, '请等待当前任务或写入结束后再删除存储文件');
      }
      storageCleanupPending = true;
      try {
        return send(res, await jobs.run({ type: 'storageDelete', ...input }));
      } finally {
        storageCleanupPending = false;
      }
    }
    if (resource === 'app' && id === 'storage' && count === 3 && action === 'delete-batch' && method === 'POST') {
      const input = await readBody(req, schemas.storageDeleteBatch);
      if (mutations > 1 || storageCleanupExclusive() || storageWorkBusy()) {
        throw new ApiError(40901, '请等待当前任务或写入结束后再删除存储文件');
      }
      storageCleanupPending = true;
      try {
        return send(res, await jobs.run({ type: 'storageDeleteBatch', ...input }));
      } finally {
        storageCleanupPending = false;
      }
    }
    if (resource === 'app' && id === 'storage' && count === 3 && action === 'reminder' && method === 'GET') {
      return send(res, await jobs.run({ type: 'storageReminder' }));
    }
    if (resource === 'app' && id === 'storage' && count === 3 && action === 'reminders' && method === 'POST') {
      const input = await readBody(req, schemas.versionReminderRecord);
      return send(res, await jobs.run({ type: 'storageReminderRecord', ...input }));
    }
    if (resource === 'app' && id === 'storage' && count === 3 && action === 'compact' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      if (compacting || mutations > 1 || store.sessions().some(s =>
        agent.isActive(s.id) || pipeline.hasActiveRun(s.id) || dag?.hasActiveRun(s.id) || orchestrator.hasActiveTasks(s.id))) {
        throw new ApiError(40901, '请等待当前任务或写入完成后再整理数据库');
      }
      compacting = true;
      try {
        return send(res, await jobs.run({ type: 'compact' }));
      } finally {
        compacting = false;
      }
    }

    if (method === 'GET' && resource === 'activity' && count === 1) {
      return send(res, store.sessionActivity(gate.listPending(), url.searchParams.get('metrics') === '1'
        ? (sid, tid) => taskUsage.activeElapsed(sid, tid) : undefined));
    }
    if (method === 'GET' && resource === 'activity' && id === 'history' && action === 'export' && count === 3) {
      const range = url.searchParams.get('range') ?? '7d';
      if (!isTaskHistoryRange(range)) throw badRequest();
      const rawQuery = url.searchParams.get('q') ?? '';
      if (rawQuery.length > TASK_HISTORY_QUERY_MAX) throw badRequest();
      const query = normalizeTaskHistoryQuery(rawQuery);
      const status = url.searchParams.get('status') ?? 'all';
      if (status !== 'all' && !isTaskHistoryStatus(status)) throw badRequest();
      const issue = url.searchParams.get('issue') ?? 'all';
      if (issue !== 'all' && !isTaskHistoryIssue(issue)) throw badRequest();
      const exported = store.taskHistoryCsv(range, Date.now(), query, status, issue);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="creaone-task-history-${range}.csv"`,
        'Cache-Control': 'no-store',
        'Access-Control-Expose-Headers': 'X-Creaone-Export-Records, X-Creaone-Export-Truncated, X-Creaone-Export-Generated-At',
        'X-Creaone-Export-Records': String(exported.records),
        'X-Creaone-Export-Truncated': exported.truncated ? '1' : '0',
        'X-Creaone-Export-Generated-At': exported.generatedAt
      });
      res.end(exported.csv);
      return;
    }
    if (method === 'GET' && resource === 'activity' && id === 'history' && count === 2) {
      const range = url.searchParams.get('range') ?? '7d';
      if (!isTaskHistoryRange(range)) throw badRequest();
      const rawQuery = url.searchParams.get('q') ?? '';
      if (rawQuery.length > TASK_HISTORY_QUERY_MAX) throw badRequest();
      const query = normalizeTaskHistoryQuery(rawQuery);
      const status = url.searchParams.get('status') ?? 'all';
      if (status !== 'all' && !isTaskHistoryStatus(status)) throw badRequest();
      const issue = url.searchParams.get('issue') ?? 'all';
      if (issue !== 'all' && !isTaskHistoryIssue(issue)) throw badRequest();
      const before = url.searchParams.get('before');
      if (before === null) return send(res, store.taskHistory(range, Date.now(), undefined, query, status, issue));
      const cursor = parseTaskHistoryCursor(before);
      if (!cursor || cursor.range !== range || cursor.query !== query
        || cursor.status !== status || cursor.issue !== issue) throw badRequest();
      return send(res, store.taskHistory(range, cursor.at, cursor, query, status, issue));
    }

    if (resource === 'workspaces') {
      if (count === 1 && method === 'GET') return send(res, store.workspaces());
      if (count === 1 && method === 'POST') return send(res, store.createWorkspace(await readBody(req, schemas.workspace)));
      if (id && action === 'project-actions') {
        if (count === 3 && (method === 'GET' || method === 'PATCH')) {
          const { kind, rootPath } = store.workspace(id);
          if (method === 'PATCH') {
            if (kind !== 'coding' || !rootPath) throw new ApiError(40001, '仅编码工作空间支持项目验证配置');
            const input = await readBody(req, saveWorkspaceProjectActionsSchema);
            validateProjectActionModule(rootPath, input.modulePath ?? '');
            store.saveWorkspaceProjectActions(id, input);
          }
          const config = store.getWorkspaceProjectActions(id);
          const detected = await detectHostJavaAndMaven(rootPath, shutdown.signal, projectActionExecutor);
          return send(res, { config, presets: projectActionPresets(config, rootPath), detected });
        }
        if (count === 4 && nested === 'check' && method === 'POST') {
          const { rootPath } = store.workspace(id);
          const input = await readBody(req, checkWorkspaceProjectActionsSchema);
          const config = store.getWorkspaceProjectActions(id);
          return send(res, await checkProjectActionsEnvironment(rootPath, { ...config, ...input }, shutdown.signal, projectActionExecutor));
        }
      }
      if (count === 2 && method === 'DELETE' && id) {
        if (deletingWorkspaces.has(id)) throw new ApiError(40301, '该工作空间正在删除');
        store.workspace(id);
        const sessions = store.sessions(id);
        if (sessions.some(({ id }) => deletingSessions.has(id) || updatingVersions.has(id) ||
          (agent.isActive(id) && !pipeline.hasActiveRun(id) && !dag?.hasActiveRun(id)))) {
          throw new ApiError(40301, '请先停止该工作空间中的任务');
        }
        deletingWorkspaces.add(id);
        try {
          await Promise.all(sessions.map(async session => {
            await Promise.all([pipeline.abortSessionRuns(session.id), dag?.abortSessionRuns(session.id)]);
          }));
          await agent.forget(sessions.map(session => session.id), () => store.deleteWorkspace(id));
          await Promise.all(sessions.map(session => forgetSession(session.id)));
          return send(res, { deleted: true });
        } finally {
          deletingWorkspaces.delete(id);
        }
      }
    }

    if (resource === 'orchestration' && count === 2) {
      if (id === 'presets' && method === 'GET') return send(res, ORCHESTRATION_PRESETS);
      if (id === 'profile' && method === 'GET') return send(res, store.orchestrationProfile());
      if (id === 'profile' && method === 'PATCH') {
        return send(res, store.patchOrchestrationProfile(await readBody(req, orchestrationProfilePatchSchema)));
      }
      if (id === 'preflight' && method === 'POST') {
        return send(res, await pipeline.preflight(await readBody(req, orchestrationPreflightSchema)));
      }
    }
    if (resource === 'orchestration' && id === 'graphs') {
      if (count === 2 && method === 'GET') return send(res, store.workflowGraphs());
      if (count === 2 && method === 'POST') return send(res, store.createWorkflowGraph(await readBody(req, createWorkflowGraphSchema)));
      if (count === 3 && action && method === 'PATCH') {
        return send(res, store.updateWorkflowGraph(action, await readBody(req, updateWorkflowGraphSchema)));
      }
      if (count === 3 && action && method === 'DELETE') return send(res, store.deleteWorkflowGraph(action));
      if (count === 4 && action && method === 'POST' && (nested === 'activate' || nested === 'reset')) {
        await readBody(req, emptyBodySchema);
        return send(res, nested === 'activate' ? store.activateWorkflowGraph(action) : store.resetWorkflowGraph(action));
      }
    }
    if (resource === 'orchestration' && id === 'roles') {
      if (count === 2 && method === 'GET') return send(res, dag!.roles());
      if (count === 3 && action && (method === 'PUT' || method === 'PATCH')) {
        const input = await readBody(req, dagRolePresetSchema.omit({ roleId: true, revision: true, origin: true }).strip());
        return send(res, dag!.saveRole({ ...input, roleId: action }));
      }
      if (count === 3 && action && method === 'DELETE') return send(res, dag!.deleteRole(action));
      if (count === 4 && action && nested === 'reset' && method === 'POST') {
        await readBody(req, emptyBodySchema);
        return send(res, dag!.resetRole(action));
      }
    }
    if (resource === 'orchestration' && id === 'modules') {
      if (count === 2 && method === 'GET') return send(res, dag!.modules());
      if (count === 3 && action && (method === 'PUT' || method === 'PATCH')) {
        const input = await readBody(req, dagModuleSchema.omit({ moduleId: true, revision: true, origin: true }).strip());
        return send(res, dag!.saveModule({ ...input, moduleId: action }));
      }
      if (count === 3 && action && method === 'DELETE') return send(res, dag!.deleteModule(action));
    }
    if (resource === 'orchestration' && id === 'dags') {
      if (count === 2 && method === 'GET') return send(res, dag!.templates());
      if (count === 2 && method === 'POST') {
        return send(res, dag!.createTemplate(await readBody(req, dagWorkflowSchema)));
      }
      if (count === 3 && action && method === 'GET') {
        const revision = url.searchParams.has('revision') ? Number(url.searchParams.get('revision')) : undefined;
        if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) throw badRequest();
        return send(res, dag!.template(action, revision));
      }
      if (count === 3 && action && method === 'PUT') {
        const input = await readBody(req, z.strictObject({
          expectedRevision: z.number().int().min(1), workflow: dagWorkflowSchema,
        }));
        return send(res, dag!.updateTemplate(action, input.expectedRevision, input.workflow));
      }
      if (count === 3 && action && method === 'DELETE') return send(res, dag!.deleteTemplate(action));
      if (count === 3 && action === 'preview' && method === 'POST') {
        const input = await readBody(req, z.union([
          z.strictObject({
            workflow: dagWorkflowDraftSchema,
            prompt: z.string().max(24_000).default(''),
            sessionId: z.string().min(1).max(256).optional(),
          }),
          dagWorkflowDraftSchema,
        ]));
        const workflow = 'workflow' in input ? input.workflow : input;
        const prompt = 'workflow' in input ? input.prompt : '';
        const sessionId = 'workflow' in input && 'sessionId' in input ? input.sessionId ?? '' : '';
        const normalized = dagWorkflowSchema.parse(workflow);
        return send(res, { ...await dag!.preflight(normalized, prompt, sessionId), workflow: normalized });
      }
      if (count === 3 && action === 'trigger' && method === 'POST') {
        const input = await readBody(req, dagTriggerCheckSchema);
        const session = store.session(input.sessionId);
        const existing = dag!.triggerClaim(input.sessionId, input.messageId);
        if (existing) return send(res, { action: 'already_claimed', run: existing, candidates: [] });
        if (input.confirmedGraphId || input.confirmedRevision) {
          if (!input.confirmedGraphId || !input.confirmedRevision) throw badRequest();
          const record = dag!.template(input.confirmedGraphId, input.confirmedRevision);
          if (record.workflow.trigger.mode !== 'recommend') {
            throw new ApiError(40001, '只有智能推荐模板需要二次确认');
          }
          const startInput = {
            graphId: record.graphId, revision: record.revision, prompt: input.text,
            triggerSource: 'recommend_confirmed' as const, triggerReason: '用户确认了智能推荐',
          };
          const key = input.sessionId + '\u0000' + input.messageId;
          if (dagTriggersInFlight.has(key)) return send(res, { action: 'in_progress', candidates: [] });
          dagTriggersInFlight.add(key);
          try {
            let run;
            try {
              run = await dag!.start(input.sessionId, startInput,
                runId => { dag!.claimTrigger(input.sessionId, input.messageId, runId); });
            }
            catch (error) {
              if (!(error instanceof ApiError) || error.code !== 40301 ||
                  !['进行中', '活跃', '协同任务'].some(text => error.message.includes(text))) throw error;
              run = (await enqueueDag(input.sessionId, startInput,
                runId => { dag!.claimTrigger(input.sessionId, input.messageId, runId); })).run;
            }
            return send(res, { action: 'started', run, candidates: [] });
          } finally { dagTriggersInFlight.delete(key); }
        }
        const matches = dag!.triggerMatches(input.text, session.workspaceId);
        if (!matches.length) return send(res, { action: 'none', candidates: [] });
        const summary = matches.map(match => ({
          graphId: match.record.graphId, revision: match.record.revision, name: match.record.workflow.name,
          mode: match.mode, reason: match.reason, explicit: match.explicit,
          nodes: match.record.workflow.nodes.map(node => ({ id: node.id, title: node.title, kind: node.kind, access: node.access })),
        }));
        if (matches.length !== 1 || matches[0].mode !== 'auto') {
          return send(res, { action: 'confirm', candidates: summary });
        }
        const key = input.sessionId + '\u0000' + input.messageId;
        if (dagTriggersInFlight.has(key)) return send(res, { action: 'in_progress', candidates: summary });
        dagTriggersInFlight.add(key);
        try {
          const match = matches[0];
          const startInput = {
            graphId: match.record.graphId, revision: match.record.revision, prompt: input.text,
            triggerSource: 'auto' as const, triggerReason: match.reason,
          };
          let run;
          try {
            run = await dag!.start(input.sessionId, startInput,
              runId => { dag!.claimTrigger(input.sessionId, input.messageId, runId); });
          }
          catch (error) {
            if (!(error instanceof ApiError) || error.code !== 40301 ||
                !['进行中', '活跃', '协同任务'].some(text => error.message.includes(text))) throw error;
            run = (await enqueueDag(input.sessionId, startInput,
              runId => { dag!.claimTrigger(input.sessionId, input.messageId, runId); })).run;
          }
          return send(res, { action: 'started', run, candidates: summary });
        } finally { dagTriggersInFlight.delete(key); }
      }
    }
    if (resource === 'dag-runs') {
      if (count === 1 && method === 'GET') return send(res, dag!.runs());
      if (count === 2 && id && method === 'GET') return send(res, dag!.run(id));
      if (count === 3 && id && action === 'recovery' && method === 'GET') {
        return send(res, dag!.recoveryPreview(id));
      }
      if (count === 3 && id && action === 'evidence' && method === 'GET') {
        return send(res, dag!.runEvidence(id));
      }
      if (count === 3 && id && action === 'decision' && method === 'POST') {
        return send(res, dag!.decide(id, await readBody(req, dagDecisionSchema)));
      }
      if (count === 3 && id && action === 'retry' && method === 'POST') {
        const input = await readBody(req, z.strictObject({
          nodeId: z.string().min(1), expectedRevision: z.number().int().min(1),
          feedback: z.string().max(8000).optional(),
        }));
        return send(res, dag!.retry(id, input.nodeId, input.expectedRevision, input.feedback));
      }
      if (count === 3 && id && action === 'abort' && method === 'POST') {
        await readBody(req, emptyBodySchema);
        return send(res, await dag!.abort(id));
      }
    }
    if (resource === 'workflows' && id && count === 3) {
      if (action === 'approve' && method === 'POST') return send(res, await pipeline.approve(id, await readBody(req, workflowApproveSchema)));
      if (action === 'abort' && method === 'POST') {
        await readBody(req, emptyBodySchema);
        return send(res, await pipeline.abort(id));
      }
      if (action === 'recover' && method === 'POST') {
        await readBody(req, emptyBodySchema);
        return send(res, await pipeline.resumeInterrupted(id));
      }
      if (action === 'export' && method === 'GET') return send(res, pipeline.exportMarkdown(id));
      if (action === 'continue' && method === 'POST') {
        const input = await readBody(req, workflowContinueSchema);
        return send(res, await pipeline.continueRun(id, input.extraRounds ?? 0));
      }
    }
    if (resource === 'workflows' && id && count === 5 && action === 'stages' && nested && operation === 'retry' && method === 'POST') {
      return send(res, await pipeline.retryStage(id, nested as Parameters<typeof pipeline.retryStage>[1], await readBody(req, workflowRetryStageSchema)));
    }

    if (resource === 'external-sessions') {
      if (count === 1 && method === 'GET') {
        const parsed = externalSessionHarnessSchema.safeParse(url.searchParams.get('harnessId'));
        if (!parsed.success) throw badRequest();
        const query = url.searchParams.get('q') ?? '';
        const cursor = url.searchParams.get('cursor') ?? undefined;
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? undefined : Number(rawLimit);
        if (query.length > 512 || (cursor?.length ?? 0) > 4096 ||
            (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100))) throw badRequest();
        return send(res, await externalSessions.list(parsed.data, {
          ...(query.trim() ? { query } : {}),
          ...(cursor ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }, shutdown.signal));
      }
      if (count === 2 && id === 'preview' && method === 'POST') {
        const input = await readBody(req, schemas.externalSessionPreview);
        return send(res, await externalSessions.preview({
          harnessId: input.harnessId, profileKey: input.profileKey, externalId: input.externalId,
        }, {
          ...(input.cursor ? { cursor: input.cursor } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        }, shutdown.signal));
      }
      if (count === 2 && id === 'import' && method === 'POST') return send(res, await externalSessions.import(
        await readBody(req, schemas.externalSessionImport), shutdown.signal));
      throw new ApiError(40401, '接口不存在');
    }

    if (resource === 'harnesses') {
      if (count === 1 && method === 'GET') {
        return send(res, url.searchParams.get('refresh') === '1' ? await registry.listFresh() : await registry.list());
      }
      if (id === 'updates' && count === 2 && method === 'GET') {
        return send(res, await checkHarnessUpdates(await registry.versions(), shutdown.signal));
      }
      if (id === 'acp' && count === 3 && action === 'presets' && method === 'GET') return send(res, ACP_HARNESS_PRESETS);
      if (id === 'acp' && count === 2 && method === 'POST') {
        const input = await readBody(req, createAcpHarnessSchema);
        const target = acpHarnessId(input, registry, new Set(store.deletedAcpHarnessIds()));
        registry.register(acpAdapter(store.saveCustomAcpHarness(target, input, host)));
        return send(res, await registry.probe(target));
      }
      if (id === 'acp' && count === 3 && action && method === 'DELETE') {
        if (!action.startsWith('acp-') || registry.get(action).kind !== 'acp') throw new ApiError(40301, '内置引擎不可删除');
        if (agent.isHarnessActive(action) || orchestrator.usesHarness(action) || pipeline.usesHarness(action) || dag?.usesHarness(action)) {
          throw new ApiError(40301, '该引擎仍有运行中的轮次、协同任务或流水线');
        }
        store.deleteCustomAcpHarness(action);
        registry.unregister(action);
        const result: DeleteAcpHarnessResult = { deleted: true, id: action };
        return send(res, result);
      }
      if (count === 3 && id && action === 'probe' && method === 'POST') {
        await readBody(req, emptyBodySchema);
        return send(res, await registry.refreshProbe(id));
      }
      if (count === 3 && id && (action === 'install' || action === 'upgrade') && method === 'POST') {
        await readBody(req, emptyBodySchema);
        if (!registry.has(id)) throw new ApiError(40401, '引擎不存在');
        if (agent.isHarnessActive(id) || orchestrator.usesHarness(id) || pipeline.usesHarness(id) || dag?.usesHarness(id)) {
          throw new ApiError(40301, '该引擎正在执行任务或安装更新，请稍后再试');
        }
        return registry.withInstallation(id, async () => {
          if (action === 'upgrade') {
            const current = await registry.version(id);
            return send(res, await upgradeHarness(current, shutdown.signal, () => registry.probe(id, true)));
          }
          // 只有新入口验证成功后才替换。失败、取消或 npm 未产出可执行文件时，
          // 保留上次仍可能可用的自动入口，手动路径仍保持更高优先级。
          const result = await installHarness(id, shutdown.signal);
          if (result.installed && result.executablePath) {
            store.saveInstalledHarnessExecutable(id, result.executablePath);
          }
          const harness = await registry.probe(id, true);
          return send(res, { result, harness } satisfies HarnessInstallResponse);
        });
      }
      if (count === 3 && id && action === 'config' && method === 'PATCH') {
        const config = await readBody(req, updateHarnessConfigSchema);
        const adapter = registry.get(id);
        if (id.startsWith('acp-') && adapter.kind === 'acp') {
          registry.replace(acpAdapter(store.saveCustomAcpHarness(id, config, host, receiverChanged => {
            if (receiverChanged && (agent.isHarnessActive(id) || orchestrator.usesHarness(id) || pipeline.usesHarness(id) || dag?.usesHarness(id))) {
              throw new ApiError(40301, '该 ACP 接收方仍有运行中的轮次或任务，请结束后再修改命令、参数或环境配置');
            }
          })));
        } else {
          const { name, command, args, env, ...builtin } = config;
          if (name !== undefined || command !== undefined || args !== undefined || env !== undefined) throw badRequest();
          store.saveHarnessConfig(id, builtin);
        }
        return send(res, await registry.probe(id, true));
      }
    }

    if (resource === 'sessions') {
      if (id && method !== 'GET' && updatingVersions.has(id)) throw new ApiError(40901, '正在更新历史版本，请稍后重试');
      if (count === 1 && method === 'GET') {
        const query = url.searchParams.get('q') ?? '';
        if (query.length > 512) throw badRequest();
        const workspaceId = url.searchParams.get('workspaceId') || undefined;
        return send(res, query.trim() ? await queryDatabase(res, { type: 'search', workspaceId, query }) : store.sessions(workspaceId));
      }
      if (count === 1 && method === 'POST') {
        const input = await readBody(req, schemas.session);
        if (deletingWorkspaces.has(input.workspaceId)) throw new ApiError(40301, '该工作空间正在删除');
        return send(res, store.createSession(input));
      }
      if (count === 2 && method === 'PATCH' && id) {
        const input = await readBody(req, schemas.sessionUpdate);
        const updated = store.updateSession(id, input);
        if (input.permissionMode === 'full') agent.gate.allowPendingForFullAccess(id);
        if (input.title !== undefined) {
          // 手动改名（title_auto 已置 0）写入时间线并广播，异步自动总结此后不得覆盖。
          const event = { sessionId: id, title: updated.title };
          store.append(id, 'system', 'session_title_updated', event);
          publishAll('session_title_updated', event);
        }
        return send(res, updated);
      }
      if (count === 2 && method === 'DELETE' && id) {
        const { workspaceId } = store.session(id);
        if (deletingWorkspaces.has(workspaceId) || deletingSessions.has(id) || updatingVersions.has(id) ||
          (agent.isActive(id) && !pipeline.hasActiveRun(id) && !dag?.hasActiveRun(id))) {
          throw new ApiError(40301, '请先停止该会话中的任务');
        }
        deletingSessions.add(id);
        try {
          await Promise.all([pipeline.abortSessionRuns(id), dag?.abortSessionRuns(id)]);
          await agent.forget([id], () => store.deleteSession(id));
          await forgetSession(id);
          return send(res, { deleted: true });
        } finally {
          deletingSessions.delete(id);
        }
      }
      if (count === 4 && id && action === 'queue' && nested === 'workflows' && method === 'POST') {
        const input = await readBody(req, workflowStartSchema);
        const { workspaceId } = store.session(id);
        assertSessionNotDeleting(id, workspaceId);
        return send(res, queues.addWorkflow(id, input));
      }
      if (count === 4 && id && action === 'queue' && nested === 'dags' && method === 'POST') {
        const input = await readBody(req, startDagWorkflowSchema);
        const { workspaceId } = store.session(id);
        assertSessionNotDeleting(id, workspaceId);
        const queued = await enqueueDag(id, input);
        return send(res, { ...queued.queue, dagRunId: queued.run.id });
      }
      if (count === 3 && id && action === 'dags' && method === 'GET') return send(res, dag!.runs(id));
      if (count === 3 && id && action === 'dags' && method === 'POST') {
        const input = await readBody(req, startDagWorkflowSchema);
        const { workspaceId } = store.session(id);
        assertSessionNotDeleting(id, workspaceId);
        return send(res, await dag!.start(id, input));
      }
      if (attachmentPreview && id) {
        store.session(id);
        const meta = attachments.readMeta(id, nested);
        if (meta.kind !== 'image') return send(res, null, new ApiError(40001, '仅支持预览图片附件'), 415);
        const bytes = attachments.readBytes(id, nested, meta);
        res.writeHead(200, {
          'Content-Type': meta.mime, 'Content-Length': bytes.length,
          'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff',
        });
        res.end(bytes);
        return;
      }
      if (deliverablePreview && id) {
        const path = url.searchParams.get('path');
        if (!path || path.length > 4096) throw badRequest();
        const file = await resolveDeliverableWithJobs(store, home, id, path, jobs);
        const mime = deliverableVideoMime(file.target);
        if (!mime) throw new ApiError(40001, '仅支持在应用内预览视频文件');
        return serveDeliverableVideo(req, res, file, mime, url.searchParams.get('v'));
      }
      if (count === 4 && id && nested && method === 'GET') {
        if (url.searchParams.has('page') && (action === 'args' || action === 'output' || action === 'table' || action === 'diff')) {
          const query = url.searchParams.toString();
          const preview = req.headers.accept === 'application/x-ndjson' ? (value: ArtifactPreview) => {
            if (res.destroyed) return;
            store.session(id);
            res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
            res.write(JSON.stringify({ preview: value }) + '\n');
          } : undefined;
          try {
            const result = await queryDatabase(res, {
              type: 'page', sessionId: id, kind: action, id: nested, query,
              large: isLargePreview(id, action, nested, query),
            }, preview);
            store.session(id);
            if (!res.headersSent) return send(res, result);
            res.end(JSON.stringify({ code: 0, message: 'ok', data: result }) + '\n');
          } catch (cause) {
            if (!res.headersSent) throw cause;
            const { code, message } = apiError(cause);
            if (!res.destroyed) res.end(JSON.stringify({ code, message, data: null }) + '\n');
          }
          return;
        }
        if (action === 'args' || action === 'output') return send(res, toolDetail(store, id, nested, action));
        if (action === 'table') return send(res, tableDetail(store, id, nested));
        if (action === 'diff') return send(res, diffDetail(store, id, nested, url.searchParams));
      }
      // 停止当前轮并发送的操作进度：断线重试、重复提交与重连时按请求标识查询和处理。
      if (id && action === 'turn-input' && nested === 'operations' && operation) {
        if (method === 'GET' && count === 5) return send(res, turnInput.operation(id, operation));
        if (method === 'POST' && count === 6 && parts[5] === 'resolve') {
          return send(res, turnInput.resolve(id, operation, await readBody(req, schemas.turnInputResolve)));
        }
      }
      if (count === 3 && id) {
        if (method === 'POST' && action === 'previews') {
          store.session(id);
          const input = await readBody(req, previewTicketsSchema);
          return send(res, { tickets: await Promise.all(input.resources.map(resource => issuePreviewTicket(id, resource))) });
        }
        if (method === 'POST' && action === 'attachments') {
          store.session(id);
          const input = await readBody(req, schemas.attachmentUpload, maxAttachmentBodyBytes);
          const { workspaceId } = store.session(id);
          assertSessionNotDeleting(id, workspaceId);
          return send(res, attachments.save(id, input, store.sentAttachmentIds(id)));
        }
        if (method === 'GET' && action === 'browser') return send(res, browser.get(id));
        if (method === 'GET' && (action === 'versions' || action === 'source-turn')) {
          store.session(id);
          const value = url.searchParams.get(action === 'versions' ? 'path' : 'turnId');
          if (!value || value.length > 4096) throw badRequest();
          const result = await queryDatabase(res, action === 'versions'
            ? { type: 'versions', sessionId: id, path: value }
            : { type: 'sourceTurn', sessionId: id, turnId: value });
          store.session(id);
          return send(res, result);
        }
        if (method === 'GET' && action === 'files') {
          store.session(id);
          const catalog = await queryDatabase(res, { type: 'files', sessionId: id });
          store.session(id);
          return send(res, catalog);
        }
        if (method === 'GET' && action === 'history') {
          const cursor = url.searchParams.get('before');
          let before: number | undefined;
          if (cursor !== null) {
            const parsed = Number(cursor);
            if (cursor.length > 128 || !Number.isFinite(parsed) || parsed <= 0 ||
                String(parsed) !== cursor) throw badRequest();
            before = parsed;
          }
          // 用户打开会话（首次页）时补偿此前写入时间线失败的编排总结；失败记录保留脱敏错误码与重试次数。
          if (cursor === null) pipeline.recoverWorkflowChatDeliveries(id);
          const page = store.historyPage(id, before, compact);
          const turnIds = new Set<string>();
          for (const { payload } of page.events) {
            if (typeof payload.turnId === 'string') turnIds.add(payload.turnId);
          }
          send(res, { ...page, usage: taskUsage.list(id, [...turnIds]) });
          if (compact && cursor === null) warmFileSources(page.before ? id : undefined);
          if (compact && page.events.some(({ payload }) => payload.argsRef || payload.outputRef)) {
            // 预热失败不影响历史消息，真正打开产物时仍会正常重试。
            void jobs.preparePreview().catch(() => {});
          }
          return;
        }
        if (method === 'GET' && action === 'events') return send(res, store.workbenchEvents(id));
        if (method === 'GET' && action === 'handoff-options') {
          assertSessionAvailable(id);
          return send(res, agent.handoffOptions(id));
        }
        if (method === 'GET' && action === 'handoff-card') {
          assertSessionAvailable(id);
          const harnessId = url.searchParams.get('harnessId') ?? '';
          if (!harnessId) throw badRequest();
          return send(res, agent.handoffCard(id, harnessId));
        }
        if (method === 'POST' && action === 'handoff-confirm') {
          assertSessionAvailable(id);
          return send(res, agent.confirmHandoff(id, await readBody(req, schemas.handoffConfirm)));
        }
        if (method === 'POST' && action === 'handoff-cancel') {
          assertSessionAvailable(id);
          return send(res, agent.cancelHandoff(id, await readBody(req, schemas.handoffCancel)));
        }
        if (method === 'PATCH' && action === 'reviews') {
          const input = await readBody(req, schemas.reviewEdit);
          assertSessionNotDeleting(id, store.session(id).workspaceId);
          return send(res, store.editReview(id, input));
        }
        if (method === 'GET' && action === 'write-recovery') return send(res, snapshots.journal.list(id));
        if (method === 'GET' && action === 'snapshots') return send(res, snapshots.list(id, compact));
        if (method === 'GET' && action === 'checkpoints') {
          const list = store.gitCheckpoints(id);
          return send(res, compact ? list.map(fileSummaries) : list);
        }
        if (method === 'GET' && action === 'approvals') {
          store.session(id);
          return send(res, gate.listPending(id));
        }
        if (method === 'GET' && action === 'tasks') {
          const list = store.agentTasks(id).map(publicAgentTask);
          return send(res, compact ? list.map(fileSummaries) : list);
        }
        if (method === 'GET' && action === 'workflows') return send(res, store.workflowRuns(id));
        if (method === 'POST' && action === 'workflows') return send(res, await pipeline.start(id, await readBody(req, workflowStartSchema)));
        if (streaming) {
          store.session(id);
          // 浏览器 EventSource 不能自定义请求头，重连时通过 after 查询参数带上最后收到的事件 ID，只补发其后的帧。
          const last = req.headers['last-event-id'] ?? url.searchParams.get('after');
          return streams.connect(id, res, typeof last === 'string' ? last : undefined,
            agent.activeTurnId(id) ?? pipeline.activeTurnId(id) ?? dag?.activeTurnId(id), compact);
        }
        if (method === 'GET' && action === 'usage') {
          store.session(id);
          return send(res, taskUsage.list(id));
        }
        if (action === 'queue') {
          if (method === 'GET') {
            store.session(id);
            return send(res, queues.get(id));
          }
          if (method === 'POST') {
            const input = await readBody(req, schemas.message);
            const { workspaceId } = store.session(id);
            assertSessionNotDeleting(id, workspaceId);
            return send(res, queues.add(id, input));
          }
          if (method === 'PATCH') {
            const input = await readBody(req, schemas.queueEdit);
            const { workspaceId } = store.session(id);
            assertSessionNotDeleting(id, workspaceId);
            return send(res, queues.edit(id, input));
          }
        }
        if (method === 'POST' && action === 'messages') {
          const input = await readBody(req, schemas.message);
          assertSessionAvailable(id);
          // 优先消息登记后到新轮提交前，不允许普通直发插到中间；排队仍然可以。
          if (turnInput.hasPending(id)) {
            throw new ApiError(40901, '请先处理「停止当前轮并发送」；也可以把新要求加入队列', 'OPERATION_ACTIVE');
          }
          // 队列暂停时仍可单独处理当前轮未完成的步骤，不会连带恢复后续指令。
          const queue = queues.get(id);
          if (queue.items.length && !queue.paused) throw new ApiError(40301, '请加入队列，或先处理待发送指令');
          const session = store.session(id);
          const imported = store.externalSessionImport(id);
          const target = input.harnessId ?? session.activeHarness ?? NATIVE_HARNESS;
          const keepsNativeRoute = input.modelSource !== 'creaone' && !input.providerId && !store.sessionProvider(id);
          if (imported?.resumeBound && keepsNativeRoute && target === imported.sourceHarness &&
              (target === 'claude-code' || target === 'codex')) {
            const binding = store.harnessBinding(id, target);
            if (binding?.externalSessionId) {
              const externalSessionId = binding.externalSessionId;
              const cwd = store.workspace(session.workspaceId).rootPath ?? hostHomeDirectory();
              // HTTP 入口先做轻量预检，保留同步拒绝；session-router 在真正派发前
              // 再做一次完整核验，不能为了省一次分页就跳过最终内容校验。
              await externalSessions.withResumeCheck(id, () =>
                externalSessions.verifyResume(id, target, externalSessionId, cwd, shutdown.signal, {
                  fullHistory: false,
                }));
              // 异步核验期间可能被删除、启动编排、入队或发起「停止当前轮并发送」，需二次复核。
              assertSessionAvailable(id);
              if (turnInputOperations.pending(id)) {
                throw new ApiError(40901, '请先处理「停止当前轮并发送」；也可以把新要求加入队列', 'OPERATION_ACTIVE');
              }
              const latestQueue = queues.get(id);
              if (latestQueue.items.length && !latestQueue.paused) {
                throw new ApiError(40301, '请加入队列，或先处理待发送指令');
              }
            }
          }
          const started = agent.start(id, input);
          await started.ready;
          return send(res, { turnId: started.turnId, accepted: started.accepted });
        }
        if (method === 'POST' && action === 'guidance') {
          const input = await readBody(req, schemas.guidance);
          assertSessionAvailable(id);
          return send(res, await queues.guide(id, input));
        }
        if (method === 'POST' && action === 'harness') {
          const input = await readBody(req, switchSessionHarnessSchema);
          assertSessionAvailable(id);
          return send(res, agent.switchHarness(id, input));
        }
        if (method === 'POST' && action === 'compact') {
          const input = await readBody(req, schemas.compact);
          assertSessionAvailable(id);
          return send(res, await agent.compactSession(id, input));
        }
        if (method === 'POST' && action === 'abort') {
          // 旧客户端不带请求体；新版带上预期轮次，迟到的停止不会波及后来启动的轮次。
          const { turnId } = await readBody(req, schemas.sessionAbort);
          store.session(id);
          if (turnId && (agent.activeTurnId(id) ?? pipeline.activeTurnId(id) ?? dag?.activeTurnId(id)) !== turnId) {
            throw new ApiError(40901, '当前轮次已变化，没有发送停止请求', 'TURN_CHANGED');
          }
          if (pipeline.hasActiveRun(id)) {
            await pipeline.abortSessionRuns(id);
            return send(res, { aborted: true });
          }
          if (dag?.hasActiveRun(id)) {
            await dag.abortSessionRuns(id);
            return send(res, { aborted: true });
          }
          return send(res, { aborted: await agent.abort(id) });
        }
        if (action === 'turn-input' && method === 'GET') return send(res, turnInput.snapshot(id));
        if (action === 'turn-input' && method === 'POST' && count === 3) {
          return send(res, await turnInput.stopAndSend(id, await readBody(req, schemas.stopAndSend)));
        }
      }
      if (id && action === 'tasks' && nested && operation === 'draft' && count === 5 && method === 'GET') {
        return send(res, await orchestrator.draftPreview(id, nested));
      }
      if (id && action === 'tasks' && nested && count === 5 && method === 'POST') {
        if (operation === 'draft') {
          const input = await readBody(req, draftSubmitSchema);
          assertSessionAvailable(id);
          return send(res, await orchestrator.draftSubmit(id, nested, input));
        }
        if (operation === 'merge') {
          const { force } = await readBody(req, mergeTaskSchema);
          assertSessionAvailable(id);
          return send(res, await orchestrator.mergeTask(id, nested, force === true));
        }
        if (operation === 'cancel') {
          await readBody(req, emptyBodySchema);
          assertSessionAvailable(id);
          return send(res, await orchestrator.cancelSessionTask(id, nested));
        }
        if (operation === 'discard') {
          await readBody(req, emptyBodySchema);
          assertSessionAvailable(id);
          return send(res, await orchestrator.discardTask(id, nested));
        }
      }
      if (id && action === 'browser' && method === 'POST') {
        if (count === 4 && nested === 'open') {
          const { url, mode } = await readBody(req, browserOpenSchema);
          return send(res, await browser.open(id, url, mode));
        }
        if (count === 4 && nested === 'observe') {
          const { mode } = await readBody(req, browserObserveSchema);
          return send(res, await browser.observe(id, mode));
        }
        if (count === 4 && nested === 'act') return send(res, await browser.act(id, await readBody(req, browserActSchema)));
        if (count === 4 && nested === 'visibility') {
          const { visible } = await readBody(req, browserVisibilitySchema);
          return send(res, await browser.setVisibility(id, visible));
        }
        if (count === 4 && nested === 'close') {
          await readBody(req, emptyBodySchema);
          return send(res, await browser.closePage(id));
        }
        if (count === 5 && nested === 'handoff' && operation === 'resolve') {
          const { action } = await readBody(req, browserResolveSchema);
          return send(res, await browser.resolve(id, action));
        }
      }
      if (count === 4 && id && action === 'export' && method === 'POST' && (nested === 'excel' || nested === 'word' || nested === 'table')) {
        const session = store.session(id);
        assertSessionNotDeleting(id, session.workspaceId);
        const root = store.workspace(session.workspaceId).rootPath;
        const turnId = randomUUID();
        const context = {
          sessionId: id, turnId, snapshots, signal: shutdown.signal,
          // 生成文档期间会话可能被并发删除：落盘前再次确认会话仍在且未处于删除中，避免留下孤儿快照。
          beforeSave: () => assertSessionNotDeleting(id, store.session(id).workspaceId),
          onSnapshot: (snapshot: Parameters<AgentLoop['recordSnapshot']>[2]) => agent.recordSnapshot(id, turnId, snapshot, 'export'),
        };
        const target = (name: string) => root
          ? resolveHostPath(root, name, { allowMissing: true, protectedHome: home }).target
          : workspacePath(home, join('exports', id, name), true);
        if (nested === 'table') {
          const { eventId, indices } = await readBody(req, schemas.exportTableRows);
          let table = cachedTableExport(store, id, eventId, indices);
          if (!table) {
            await queryDatabase(res, { type: 'page', kind: 'table', sessionId: id, id: eventId, query: 'page=0' });
            table = cachedTableExport(store, id, eventId, indices);
            if (!table) throw new ApiError(40901, '表格缓存已更新，请重试');
          }
          const name = officeExportName(table.title, '.xlsx');
          return send(res, await agent.withFileTargetLock(id, target(name), () =>
            exportExcelToWorkspace(root, table!, context)));
        }
        let result;
        if (nested === 'excel') {
          const payload = await readBody(req, schemas.exportExcel);
          const name = officeExportName(payload.title, '.xlsx', payload.fileName);
          result = await agent.withFileTargetLock(id, target(name), () =>
            exportExcelToWorkspace(root, payload, context));
        } else {
          const payload = await readBody(req, schemas.exportWord);
          const name = officeExportName(payload.title, '.docx', payload.fileName);
          result = await agent.withFileTargetLock(id, target(name), () =>
            exportWordToWorkspace(root, payload, context));
        }
        return send(res, result);
      }
      if (count === 4 && id && action === 'versions' && method === 'POST' && (nested === 'storage' || nested === 'move')) {
        const job: DatabaseJob = nested === 'storage'
          ? { type: 'versionStorage', sessionId: id, input: await readBody(req, schemas.versionStorage) }
          : { type: 'versionMove', sessionId: id, input: await readBody(req, schemas.versionMove) };
        const { workspaceId } = store.session(id);
        assertSessionNotDeleting(id, workspaceId);
        const clean = job.type === 'versionStorage' && (job.input.action === 'clean' || job.input.action === 'run');
        const cleanSessions = clean && job.type === 'versionStorage' &&
          (job.input.action === 'run' || job.input.scope === 'all')
          ? store.sessions().map(session => session.id) : [id];
        const batch = job.input.action === 'linkBatch';
        if (clean || batch || job.input.action === 'link' || job.input.action === 'unlink') {
          if (cleanSessions.some(sessionId => agent.isActive(sessionId) || orchestrator.hasActiveTasks(sessionId) ||
              pipeline.hasActiveRun(sessionId) || dag?.hasActiveRun(sessionId)) ||
              ((clean || batch) && (mutations > 1 || cleanSessions.some(sessionId => queues.get(sessionId).items.length)))) {
            throw new ApiError(40901, '请在任务及文件操作结束后重试');
          }
        }
        if (clean || batch) for (const sessionId of cleanSessions) updatingVersions.add(sessionId);
        try {
          const result = await queryDatabase(res, job);
          store.session(id);
          return send(res, result);
        } finally {
          if (clean || batch) for (const sessionId of cleanSessions) updatingVersions.delete(sessionId);
          if (job.type === 'versionStorage' && (job.input.action === 'schedule' || job.input.action === 'run')) {
            scheduleVersionCleanup();
          }
        }
      }
      if (count === 4 && id && action === 'versions' && method === 'POST' && nested === 'compare') {
        const input = await readBody(req, schemas.versionFile);
        store.session(id);
        const comparison = await queryDatabase(res, { type: 'compare', sessionId: id, ...input });
        store.session(id);
        return send(res, comparison);
      }
      if (count === 4 && id && action === 'versions' && method === 'POST' && nested === 'copy-diff') {
        const input = await readBody(req, schemas.versionCopyDiff);
        store.session(id);
        const copied = await queryDatabase(res, { type: 'diffCopy', sessionId: id, ...input });
        store.session(id);
        return send(res, copied);
      }
      if (count === 4 && id && action === 'versions' && method === 'POST' && (nested === 'restore' || nested === 'create')) {
        const input = nested === 'restore' ? await readBody(req, schemas.restoreVersion) : await readBody(req, schemas.createVersion);
        const { path, version, versionHash } = input;
        const currentHash = 'currentHash' in input ? input.currentHash : '';
        const destination = 'destination' in input ? input.destination : undefined;
        assertSessionAvailable(id);
        if (versionHash === currentHash) throw badRequest();
        const saved = await queryDatabase(res, { type: 'versionBytes', sessionId: id, path, version }) as {
          target: string; bytes: Uint8Array;
        };
        if (res.destroyed) return;
        assertSessionAvailable(id);
        const { workspaceId } = store.session(id);
        if (store.sessions(workspaceId).some(s =>
          agent.isActive(s.id) || orchestrator.hasActiveTasks(s.id) || pipeline.hasActiveRun(s.id) || dag?.hasActiveRun(s.id))) {
          throw new ApiError(40301, '工作空间有运行中的任务，请结束后再恢复版本');
        }
        const root = store.workspace(workspaceId).rootPath;
        const source = sessionFileTarget(root, home, id, path);
        const bytes = Buffer.from(saved.bytes);
        if (source !== saved.target || hash({ bytes, mode: 0 }) !== versionHash) {
          throw new ApiError(40901, '文件或历史副本已变化，请重新比较');
        }
        const base = root ?? join(home, 'exports', id);
        if (destination) {
          const parts = destination.split(/[\\/]/u);
          if ((!root && parts.length !== 1) || parts.some(part => !isPortablePathSegment(part) || /^\.git$/iu.test(part)) ||
              extname(destination).toLowerCase() !== extname(source).toLowerCase()) {
            throw new ApiError(40301, '请输入当前工作空间内的相对路径，保留原文件扩展名');
          }
        }
        const target = destination ? sessionFileTarget(root, home, id, destination) : source;
        if (nested === 'create') {
          if (fileInfo(target)) throw new ApiError(40901, '目标已存在，请更换文件名或刷新列表');
          if (relative(base, target).split(/[\\/]/u).some(part => /^\.git$/iu.test(part))) throw badRequest();
          if (!fileInfo(dirname(target))) {
            if (destination) throw new ApiError(40401, '另存目录不存在，请选择已有目录');
            mkdirSync(dirname(target), { recursive: true });
            if (sessionFileTarget(root, home, id, path) !== target) throw badRequest();
          }
        }
        const turnId = randomUUID();
        const snapshot = snapshots.write(id, turnId, root, target,
          bytes, undefined, false, undefined, { personalExport: !root, currentHash });
        if (snapshot.id) agent.recordSnapshot(id, turnId, snapshot, destination ? 'copy' : 'restore');
        return send(res, { restored: true, path: relative(base, target) });
      }
      if (count === 4 && id && action === 'write-recovery' && nested && method === 'POST') {
        const input = await readBody(req, schemas.recoverWrite);
        assertSessionAvailable(id);
        const { workspaceId } = store.session(id);
        const busy = store.sessions(workspaceId).some(s =>
          agent.isActive(s.id) || orchestrator.hasActiveTasks(s.id) || pipeline.hasActiveRun(s.id) || dag?.hasActiveRun(s.id));
        if (busy) throw new ApiError(40301, '工作空间有运行中的任务，请结束后再核对写入');
        const result = snapshots.resolveWrite(id, nested, input);
        if (result.snapshot) agent.recordSnapshot(id, result.snapshot.turnId, result.snapshot);
        return send(res, { applied: result.applied });
      }
      if (count === 5 && id && action === 'turns' && nested && operation === 'revert' && method === 'POST') {
        const { force } = await readBody(req, schemas.revert);
        assertSessionAvailable(id);
        return send(res, await agent.revertTurn(id, nested, force === true));
      }
      if (count === 5 && id && action === 'checkpoints' && nested && operation === 'revert' && method === 'POST') {
        const input = await readBody(req, revertCheckpointSchema);
        assertSessionAvailable(id);
        return send(res, await agent.revertCheckpoint(id, nested, input));
      }
    }

    if (resource === 'scenes') {
      if (count === 1 && method === 'GET') return send(res, store.scenes());
      if (count === 1 && method === 'POST') return send(res, store.createScene(await readBody(req, sceneCreateSchema)));
      if (count === 2 && method === 'PATCH' && id) return send(res, store.updateScene(id, await readBody(req, sceneUpdateSchema)));
      if (count === 2 && method === 'DELETE' && id) {
        store.deleteScene(id);
        return send(res, { deleted: true });
      }
    }
    if (resource === 'app' && count === 3 && id === 'agent' && action === 'config') {
      if (method === 'GET') return send(res, store.agentConfig());
      if (method === 'PATCH') return send(res, store.patchAgentConfig(await readBody(req, agentConfigPatchSchema)));
    }
    if (resource === 'browser' && count === 3 && id === 'work' && action === 'clear' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      return send(res, await browser.clearWorkStorage());
    }
    if (resource === 'app' && count === 3 && id === 'update') {
      if (action === 'config' && method === 'GET') return send(res, store.updateConfig());
      if (action === 'config' && method === 'PATCH') return send(res, store.patchUpdateConfig(await readBody(req, updatePatchSchema)));
      if (action === 'check' && method === 'POST') {
        const { feedUrl } = await readBody(req, updateCheckSchema);
        const url = feedUrl ?? process.env.CREAONE_UPDATE_FEED_URL ?? store.updateConfig().feedUrl;
        const checked = await checkUpdate(url, version, shutdown.signal, updateFetch);
        lastVerifiedUpdateAsset = checked.download
          ? {
              url: checked.download.url,
              fileName: checked.download.fileName,
              ...(checked.download.sha256 ? { sha256: checked.download.sha256 } : {}),
            }
          : null;
        return send(res, checked);
      }
    }
    if (resource === 'app' && count === 3 && id === 'desktop' && action === 'config') {
      if (method === 'GET') return send(res, store.desktopConfig());
      if (method === 'PATCH') return send(res, store.patchDesktopConfig(await readBody(req, desktopConfigPatchSchema)));
    }

    if (resource === 'approvals' && count === 3 && id && action === 'resolve' && method === 'POST') {
      const { decision, reason } = await readBody(req, schemas.approval);
      return send(res, agent.gate.resolve(id, decision, reason));
    }

    if (resource === 'snapshots' && count === 3 && id && action === 'revert' && method === 'POST') {
      const { force } = await readBody(req, schemas.revert);
      return send(res, await agent.revertSnapshot(id, force === true));
    }

    if (resource === 'models') {
      if (count === 1 && method === 'GET') return send(res, store.providers().map(publicProvider));
      if (count === 1 && method === 'POST') return send(res, publicProvider(store.saveProvider(await readBody(req, schemas.provider), host)));
      if (count === 2 && id === 'discover' && method === 'POST') {
        return send(res, await models.discover(await readBody(req, schemas.modelDiscover), shutdown.signal));
      }
      if (count === 2 && id === 'context-windows' && method === 'GET') {
        return send(res, models.listContextWindows());
      }
      if (count === 2 && id === 'context-windows' && method === 'PUT') {
        const { providerId, modelId, tokens } = await readBody(req, setModelContextWindowSchema);
        const item = models.setContextWindowOverride(providerId, modelId, tokens);
        syncContextWindowSessions(item);
        return send(res, item);
      }
      if (count === 2 && id && method === 'DELETE') {
        store.deleteProvider(id);
        return send(res, { deleted: true });
      }
      if (count === 3 && id && action === 'test' && method === 'POST') {
        const { modelId } = await readBody(req, schemas.modelTest);
        return send(res, await models.test(id, modelId, shutdown.signal));
      }
    }

    if (resource === 'agent-model-connections') {
      if (count === 1 && method === 'GET') return send(res, sharedModels.publicConnections());
      if (count === 1 && method === 'POST') {
        const input = await readBody(req, agentModelConnectionSchema);
        store.provider(input.providerId);
        const saved = store.saveAgentModelConnection(input);
        return send(res, sharedModels.publicConnections().find(connection => connection.id === saved.id));
      }
      if (count === 2 && id && method === 'PUT') {
        const input = await readBody(req, agentModelConnectionSchema);
        store.provider(input.providerId);
        const saved = store.saveAgentModelConnection(input, id);
        return send(res, sharedModels.publicConnections().find(connection => connection.id === saved.id));
      }
      if (count === 2 && id && method === 'DELETE') {
        store.deleteAgentModelConnection(id);
        return send(res, { deleted: true });
      }
      if (count === 3 && id && action === 'test' && method === 'POST') {
        const { modelId } = await readBody(req, agentModelConnectionTestSchema);
        return send(res, await sharedModels.test(id, modelId, shutdown.signal));
      }
    }

    if (resource === 'magpie' && count === 2) {
      if (id === 'status' && method === 'GET') {
        return send(res, await magpie.status(url.searchParams.get('refresh') === '1'));
      }
      if (id === 'sync' && method === 'POST') return send(res, syncToStore(store, host, await readBody(req, schemas.magpieSync)));
    }

    if (resource === 'mcp') {
      if (count === 1 && method === 'GET') return send(res, store.mcpServers().map(server => mcp.publicServer(server)));
      if (count === 1 && method === 'POST') {
        const saved = store.saveMcpServer(await readBody(req, schemas.mcp), host);
        await mcp.disconnect(saved.id);
        return send(res, mcp.publicServer(saved));
      }
      if (count === 2 && id && method === 'PATCH') {
        const { enabled } = await readBody(req, schemas.mcpToggle);
        const updated = store.toggleMcpServer(id, enabled);
        await mcp.disconnect(id);
        return send(res, mcp.publicServer(updated));
      }
      if (count === 2 && id && method === 'DELETE') {
        store.deleteMcpServer(id);
        await mcp.disconnect(id);
        return send(res, { deleted: true });
      }
      if (count === 3 && id && action === 'test' && method === 'POST') {
        return send(res, await mcp.connectAndListTools(store.mcpServer(id)));
      }
    }

    if (resource === 'extensions') {
      if (count === 1 && method === 'GET') return send(res, store.extensions());
      if (count === 3 && id === 'plugins' && action === 'install' && method === 'POST') {
        const { base64Data } = await readBody(req, schemas.pluginInstall, maxPluginBodyBytes);
        const installed = await plugins.installPluginFromZip(base64Data);
        await mcp.reconcileExtensions();
        return send(res, installed);
      }
      if (count === 3 && id === 'plugins' && action === 'reload' && method === 'POST') {
        const loaded = plugins.reload();
        await mcp.reconcileExtensions();
        return send(res, loaded);
      }
      if (count === 3 && id === 'plugins' && action && method === 'PATCH') {
        const { enabled } = await readBody(req, schemas.plugin);
        const plugin = store.togglePlugin(action, enabled);
        await mcp.reconcileExtensions();
        return send(res, plugin);
      }
      if (count === 3 && id === 'plugins' && action && method === 'DELETE') {
        const removed = plugins.uninstall(action);
        await mcp.reconcileExtensions();
        return send(res, removed);
      }
      if (count === 2 && id === 'team-bundle' && method === 'GET') return send(res, store.teamBundleConfig());
      if (count === 3 && id === 'team-bundle' && action === 'sync' && method === 'POST') {
        const input = await readBody(req, schemas.teamBundleSync, 2 * maxBodyBytes);
        const result = await syncTeamBundle(store, host, input, shutdown.signal);
        await mcp.reconcileExtensions();
        return send(res, result);
      }
      if (count === 2 && id === 'skills' && method === 'POST') return send(res, store.saveSkill(await readBody(req, schemas.skill)));
      if (count === 3 && id === 'skills' && action === 'scan' && method === 'POST') {
        const { workspaceId } = await readBody(req, schemas.skillScan);
        const workspaces = workspaceId ? [store.workspace(workspaceId)] : store.workspaces();
        const roots = workspaces.flatMap(workspace => workspace.rootPath ? [workspace.rootPath] : []);
        const discovered = await scanSkills(roots, shutdown.signal);
        shutdown.signal.throwIfAborted();
        return send(res, store.upsertDiscoveredSkills(discovered));
      }
      if (count === 3 && id === 'skills' && action && method === 'PATCH') {
        const { enabled, scene } = await readBody(req, schemas.skillUpdate);
        return send(res, store.setSkillEnabled(action, enabled, scene));
      }
    }

    if (resource === 'memories') {
      if (count === 1 && method === 'GET') return send(res, store.memories(url.searchParams.get('workspaceId') || undefined));
      if (count === 1 && method === 'POST') return send(res, store.createMemory(await readBody(req, schemas.memory)));
      if (count === 2 && id && method === 'PATCH') return send(res, store.updateMemory(id, await readBody(req, schemas.memoryPatch)));
      if (count === 2 && id && method === 'DELETE') {
        store.deleteMemory(id);
        return send(res, { deleted: true });
      }
    }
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
    store.recoverInterruptedWorkflowRuns();
    pipeline.recoverWorkflowChatDeliveries();
    dag.recoverInterrupted();
    store.recoverInterruptedApprovals();
    store.recoverInterruptedTurns();
    await orchestratorMcp.start();
    await listenLoopback(server, port);
    listeningPort = (server.address() as AddressInfo).port;
    scheduleIndex();
    scheduleVersionCleanup();
    scheduleStorageRetention();
  } catch (error) {
    island.close();
    dag?.close();
    await pipeline.close();
    await Promise.allSettled([magpie.close(), orchestratorMcp.close(), agent.close(), mcp.close(), browser.close(), modelRelay.close()]);
    store.close();
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    config: { baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + prefix, token },
    desktopConfig: () => store.desktopConfig(),
    pendingApprovalIds: () => gate.listPending().map(row => row.approvalId),
    pendingApprovalTargets: () => gate.listPending().map(row => ({ approvalId: row.approvalId, sessionId: row.sessionId })),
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
    deliverable: (sessionId, path) => resolveDeliverableWithJobs(store, home, sessionId, path, jobs),
    close() {
      closing ??= (async () => {
        island.close();
        shutdown.abort();
        clearTimeout(indexTimer);
        clearTimeout(storageTimer);
        clearTimeout(retentionTimer);
        sourceWarmup?.abort();
        streams.close();
        previewTickets.clear();
        activityListeners.clear();
        const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        try {
          dag?.close();
          await Promise.allSettled([
            magpie.close(),
            pipeline.close().then(() => agent.close()),
            orchestratorMcp.close(),
            mcp.close(),
            browser.close(),
            modelRelay.close(),
            ...requests,
          ]);
          await closed;
        } finally {
          await jobs.close();
          store.close();
        }
      })();
      return closing;
    },
  };
}
