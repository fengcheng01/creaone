import { deliverableVideoMime } from '../../../common/deliverable.ts';
import { hostHomeDirectory } from '../../platform/paths.ts';
import {
  attachmentCheckSchema, browserActSchema, browserObserveSchema, browserOpenSchema, browserResolveSchema, browserVisibilitySchema,
  draftSubmitSchema, emptyBodySchema, mergeTaskSchema, NATIVE_HARNESS, previewTicketsSchema,
  schemas, switchSessionHarnessSchema, workflowStartSchema,
} from '../../shared/contract.ts';
import type { ArtifactPreview, AttachmentInput, HistoryPage, PreviewResource, Publish, Session, SessionStats } from '../../shared/contract.ts';
import { ApiError, apiError } from '../../shared/errors.ts';
import { startDagWorkflowSchema } from '../../shared/workflow-dag.ts';
import { diffDetail, fileSummaries, tableDetail, toolDetail } from '../../storage/artifact-view.ts';
import type { DatabaseJobs } from '../../storage/database-jobs.ts';
import { publicAgentTask } from '../../storage/db.ts';
import type { TurnInputOperations } from '../../storage/turn-input-operations.ts';
import { isPathAttachmentAvailableForHarness, normalizeAttachments } from '../attachment-prompt.ts';
import type { AttachmentStore } from '../attachments.ts';
import type { BrowserManager } from '../browser-manager.ts';
import { resolveDeliverableWithJobs } from '../deliverables.ts';
import type { EventStreams } from '../event-stream.ts';
import type { ExternalSessions } from '../external-sessions.ts';
import type { SessionRouter } from '../harnesses/session-router.ts';
import { badRequest, readBody, send, serveDeliverableVideo } from '../http-helpers.ts';
import type { MessageQueues } from '../message-queue.ts';
import type { PermissionGate } from '../permission-gate.ts';
import type { TaskUsageTracker } from '../task-usage.ts';
import type { TurnInputCoordinator } from '../turn-input.ts';
import type { DagWorkflowEngine } from '../workflow-dag-engine.ts';
import { handleSessionFilesRoutes } from './session-files-routes.ts';
import type { SessionFilesRouteContext } from './session-files-routes.ts';

export interface SessionsRouteContext extends Omit<SessionFilesRouteContext, 'recordSnapshot' | 'withFileTargetLock' | 'revertTurn' | 'revertCheckpoint'> {
  url: URL;
  parts: string[];
  resource: string | undefined;
  compact: boolean;
  streaming: boolean;
  attachmentPreview: boolean;
  deliverablePreview: boolean;
  maxAttachmentBodyBytes: number;
  host: undefined;
  jobs: DatabaseJobs;
  attachments: AttachmentStore;
  browser: BrowserManager;
  streams: EventStreams;
  gate: PermissionGate;
  desktop?: { abortSession(sessionId: string): void };
  taskUsage: TaskUsageTracker;
  taskBudgetLedger?: import('../task-budget.ts').TaskBudgetLedger;
  enrichSessionCost?: (session: Session) => Session;
  attachSessionCostStats?: (sessionId: string, stats: SessionStats, explicitTurnId?: string) => SessionStats;
  externalSessions: ExternalSessions;
  turnInputOperations: TurnInputOperations;
  turnInput: TurnInputCoordinator;
  agent: SessionRouter;
  deletingWorkspaces: Set<string>;
  deletingSessions: Set<string>;
  publishAll: Publish;
  isLargePreview: (sessionId: string, kind: 'args' | 'output' | 'diff' | 'table', id: string, query: string) => boolean;
  issuePreviewTicket: (sessionId: string, resource: PreviewResource) => Promise<{ url: string; expiresAt: string }>;
  warmFileSources: (sessionId?: string) => void;
  forgetSession: (sessionId: string) => Promise<void>;
  enqueueDag: (
    sessionId: string,
    input: ReturnType<typeof startDagWorkflowSchema.parse>,
    beforeCommit?: (runId: string) => void,
  ) => Promise<{ run: ReturnType<DagWorkflowEngine['run']>; queue: ReturnType<MessageQueues['get']> }>;
}

/** 处理 sessions 主路由，并将导出/版本/恢复/回滚路由委托给 session-files-routes。 */
export async function handleSessionsRoutes(ctx: SessionsRouteContext): Promise<boolean> {
  const {
    req, res, url, parts, method, resource, id, action, nested, operation, count,
    compact, streaming, attachmentPreview, deliverablePreview, maxAttachmentBodyBytes,
    home, store, writer, jobs, snapshots, attachments, browser, streams, gate, taskUsage, taskBudgetLedger,
    enrichSessionCost, attachSessionCostStats,
    externalSessions, queues, turnInputOperations, turnInput, orchestrator, pipeline, dag, agent,
    deletingWorkspaces, deletingSessions, updatingVersions, shutdownSignal,
    publishAll, isLargePreview, issuePreviewTicket, warmFileSources, forgetSession, enqueueDag,
    assertSessionAvailable, assertSessionNotDeleting, queryDatabase,
  } = ctx;

  if (resource !== 'sessions') return false;
  if (id && method !== 'GET' && updatingVersions.has(id)) throw new ApiError(40901, '正在更新历史版本，请稍后重试');
  if (count === 1 && method === 'GET') {
    const query = url.searchParams.get('q') ?? '';
    if (query.length > 512) throw badRequest();
    const workspaceId = url.searchParams.get('workspaceId') || undefined;
    const rows = query.trim() ? await queryDatabase(res, { type: 'search', workspaceId, query }) : store.sessions(workspaceId);
    const enriched = Array.isArray(rows)
      ? rows.map(session => {
        if (enrichSessionCost) return enrichSessionCost(session);
        if (!taskBudgetLedger) return session;
        const costs = taskBudgetLedger.sessionCostSummary(session.id);
        const hasSession = Object.keys(costs.sessionCostSummary.byCurrency).length > 0 || costs.sessionCostSummary.unknownRequests > 0;
        return hasSession ? { ...session, stats: { ...session.stats, sessionCostSummary: costs.sessionCostSummary } } : session;
      })
      : rows;
    send(res, enriched);
    return true;
  }
  if (count === 1 && method === 'POST') {
    const input = await readBody(req, schemas.session);
    if (deletingWorkspaces.has(input.workspaceId)) throw new ApiError(40301, '该工作空间正在删除');
    send(res, writer ? await writer.run({ type: 'createSession', input }) : store.createSession(input));
    return true;
  }
  if (count === 2 && method === 'GET' && id) {
    const session = store.session(id);
    send(res, enrichSessionCost ? enrichSessionCost(session) : session);
    return true;
  }
  if (count === 2 && method === 'PATCH' && id) {
    const input = await readBody(req, schemas.sessionUpdate);
    const updated = writer
      ? await writer.run<ReturnType<typeof store.updateSession>>({ type: 'updateSession', id, input })
      : store.updateSession(id, input);
    if (input.permissionMode === 'full') agent.gate.allowPendingForFullAccess(id);
    if (input.agentKeepAlive !== undefined) agent.setAgentKeepAlive(id, input.agentKeepAlive);
    if (input.title !== undefined) {
      // 手动改名（title_auto 已置 0）写入时间线并广播，异步自动总结此后不得覆盖。
      const event = { sessionId: id, title: updated.title };
      if (writer) await writer.run({ type: 'appendEvent', sessionId: id, role: 'system', eventType: 'session_title_updated', payload: event });
      else store.append(id, 'system', 'session_title_updated', event);
      publishAll('session_title_updated', event);
    }
    send(res, enrichSessionCost ? enrichSessionCost(updated) : updated);
    return true;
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
      send(res, { deleted: true });
      return true;
    } finally {
      deletingSessions.delete(id);
    }
  }
  if (count === 4 && id && action === 'queue' && nested === 'workflows' && method === 'POST') {
    const input = await readBody(req, workflowStartSchema);
    const { workspaceId } = store.session(id);
    assertSessionNotDeleting(id, workspaceId);
    send(res, queues.addWorkflow(id, input));
    return true;
  }
  if (count === 4 && id && action === 'queue' && nested === 'dags' && method === 'POST') {
    const input = await readBody(req, startDagWorkflowSchema);
    const { workspaceId } = store.session(id);
    assertSessionNotDeleting(id, workspaceId);
    const queued = await enqueueDag(id, input);
    send(res, { ...queued.queue, dagRunId: queued.run.id });
    return true;
  }
  if (count === 3 && id && action === 'dags' && method === 'GET') { send(res, dag!.runs(id)); return true; }
  if (count === 3 && id && action === 'dags' && method === 'POST') {
    const input = await readBody(req, startDagWorkflowSchema);
    const { workspaceId } = store.session(id);
    assertSessionNotDeleting(id, workspaceId);
    send(res, await dag!.start(id, input));
    return true;
  }
  if (attachmentPreview && id && nested) {
    store.session(id);
    const meta = attachments.readMeta(id, nested);
    if (meta.kind !== 'image') { send(res, null, new ApiError(40001, '仅支持预览图片附件'), 415); return true; }
    const bytes = attachments.readBytes(id, nested, meta);
    res.writeHead(200, {
      'Content-Type': meta.mime, 'Content-Length': bytes.length,
      'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff',
    });
    res.end(bytes);
    return true;
  }
  if (count === 4 && id && method === 'POST' && action === 'attachments' && nested === 'check') {
    const session = store.session(id);
    const input = await readBody(req, attachmentCheckSchema);
    const refs = normalizeAttachments({ attachments: input.attachments });
    const root = store.workspace(session.workspaceId).rootPath;
    const effectiveHarness = input.harnessId ?? session.activeHarness ?? NATIVE_HARNESS;
    const available: AttachmentInput[] = [];
    const unavailable: AttachmentInput[] = [];
    for (const ref of refs) {
      if ('path' in ref) {
        const ok = isPathAttachmentAvailableForHarness({
          root,
          path: ref.path,
          harnessId: effectiveHarness,
          protectedHome: snapshots.home,
        });
        (ok ? available : unavailable).push(ref);
      } else {
        const ok = attachments.isAvailable(id, ref.id, ref.kind);
        (ok ? available : unavailable).push(ref);
      }
    }
    send(res, { available, unavailable });
    return true;
  }
  if (deliverablePreview && id) {
    const path = url.searchParams.get('path');
    if (!path || path.length > 4096) throw badRequest();
    const file = await resolveDeliverableWithJobs(store, home, id, path, jobs);
    const mime = deliverableVideoMime(file.target);
    if (!mime) throw new ApiError(40001, '仅支持在应用内预览视频文件');
    await serveDeliverableVideo(req, res, file, mime, url.searchParams.get('v'));
    return true;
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
        if (!res.headersSent) { send(res, result); return true; }
        res.end(JSON.stringify({ code: 0, message: 'ok', data: result }) + '\n');
      } catch (cause) {
        if (!res.headersSent) throw cause;
        const { code, message } = apiError(cause);
        if (!res.destroyed) res.end(JSON.stringify({ code, message, data: null }) + '\n');
      }
      return true;
    }
    if (action === 'args' || action === 'output') { if (writer) await writer.flush(id); send(res, toolDetail(store, id, nested, action)); return true; }
    if (action === 'table') { if (writer) await writer.flush(id); send(res, tableDetail(store, id, nested)); return true; }
    if (action === 'diff') { if (writer) await writer.flush(id); send(res, diffDetail(store, id, nested, url.searchParams)); return true; }
  }
  // 停止当前轮并发送的操作进度：断线重试、重复提交与重连时按请求标识查询和处理。
  if (id && action === 'turn-input' && nested === 'operations' && operation) {
    if (method === 'GET' && count === 5) { send(res, turnInput.operation(id, operation)); return true; }
    if (method === 'POST' && count === 6 && parts[5] === 'resolve') {
      send(res, turnInput.resolve(id, operation, await readBody(req, schemas.turnInputResolve)));
      return true;
    }
  }
  if (count === 3 && id) {
    if (method === 'POST' && action === 'previews') {
      store.session(id);
      const input = await readBody(req, previewTicketsSchema);
      send(res, { tickets: await Promise.all(input.resources.map(resource => issuePreviewTicket(id, resource))) });
      return true;
    }
    if (method === 'POST' && action === 'attachments') {
      store.session(id);
      const input = await readBody(req, schemas.attachmentUpload, maxAttachmentBodyBytes);
      const { workspaceId } = store.session(id);
      assertSessionNotDeleting(id, workspaceId);
      send(res, attachments.save(id, input, store.sentAttachmentIds(id)));
      return true;
    }
    if (method === 'GET' && action === 'browser') { send(res, browser.get(id)); return true; }
    if (method === 'GET' && (action === 'versions' || action === 'source-turn')) {
      store.session(id);
      const value = url.searchParams.get(action === 'versions' ? 'path' : 'turnId');
      if (!value || value.length > 4096) throw badRequest();
      if (writer) await writer.flush(id);
      const result = await queryDatabase(res, action === 'versions'
        ? { type: 'versions', sessionId: id, path: value }
        : { type: 'sourceTurn', sessionId: id, turnId: value });
      store.session(id);
      send(res, result);
      return true;
    }
    if (method === 'GET' && action === 'files') {
      store.session(id);
      if (writer) await writer.flush(id);
      const catalog = await queryDatabase(res, { type: 'files', sessionId: id });
      store.session(id);
      send(res, catalog);
      return true;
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
      if (writer) await writer.flush(id);
      // 用户打开会话（首次页）时补偿此前写入时间线失败的编排总结；失败记录保留脱敏错误码与重试次数。
      if (cursor === null) pipeline.recoverWorkflowChatDeliveries(id);
      const page = await queryDatabase(res, {
        type: 'history', sessionId: id, ...(before !== undefined ? { before } : {}), compact,
      }) as HistoryPage;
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
      return true;
    }
    if (method === 'GET' && action === 'turn-activity') {
      const turnId = url.searchParams.get('turnId') ?? '';
      if (!turnId || turnId.length > 256) throw badRequest();
      const rawOffset = Number(url.searchParams.get('offset') ?? '0');
      const rawLimit = Number(url.searchParams.get('limit') ?? '80');
      if (!Number.isFinite(rawOffset) || rawOffset < 0 || !Number.isFinite(rawLimit) || rawLimit < 1) throw badRequest();
      if (writer) await writer.flush(id);
      send(res, await queryDatabase(res, {
        type: 'turnActivity', sessionId: id, turnId, offset: rawOffset, limit: rawLimit,
      }));
      return true;
    }
    if (method === 'GET' && action === 'events') { if (writer) await writer.flush(id); send(res, store.workbenchEvents(id)); return true; }
    if (method === 'GET' && action === 'handoff-options') {
      assertSessionAvailable(id);
      send(res, agent.handoffOptions(id));
      return true;
    }
    if (method === 'GET' && action === 'handoff-card') {
      assertSessionAvailable(id);
      const harnessId = url.searchParams.get('harnessId') ?? '';
      if (!harnessId) throw badRequest();
      send(res, url.searchParams.get('view') === 'paused'
        ? agent.pausedHandoffs(id, harnessId)
        : agent.handoffCard(id, harnessId));
      return true;
    }
    if (method === 'POST' && action === 'handoff-confirm') {
      assertSessionAvailable(id);
      send(res, agent.confirmHandoff(id, await readBody(req, schemas.handoffConfirm)));
      return true;
    }
    if (method === 'POST' && action === 'handoff-cancel') {
      assertSessionAvailable(id);
      send(res, agent.cancelHandoff(id, await readBody(req, schemas.handoffCancel)));
      return true;
    }
    if (method === 'PATCH' && action === 'reviews') {
      const input = await readBody(req, schemas.reviewEdit);
      assertSessionNotDeleting(id, store.session(id).workspaceId);
      send(res, writer ? await writer.run({ type: 'editReview', sessionId: id, input }) : store.editReview(id, input));
      return true;
    }
    if (method === 'GET' && action === 'write-recovery') { send(res, snapshots.journal.list(id)); return true; }
    if (method === 'GET' && action === 'snapshots') { send(res, snapshots.list(id, compact)); return true; }
    if (method === 'GET' && action === 'checkpoints') {
      const list = store.gitCheckpoints(id);
      send(res, compact ? list.map(fileSummaries) : list);
      return true;
    }
    if (method === 'GET' && action === 'approvals') {
      store.session(id);
      send(res, gate.listPending(id));
      return true;
    }
    if (method === 'GET' && action === 'tasks') {
      const list = store.agentTasks(id).map(publicAgentTask);
      send(res, compact ? list.map(fileSummaries) : list);
      return true;
    }
    if (method === 'GET' && action === 'workflows') { send(res, store.workflowRuns(id)); return true; }
    if (method === 'POST' && action === 'workflows') { send(res, await pipeline.start(id, await readBody(req, workflowStartSchema))); return true; }
    if (streaming) {
      store.session(id);
      // 浏览器 EventSource 不能自定义请求头，重连时通过 after 查询参数带上最后收到的事件 ID，只补发其后的帧。
      const last = req.headers['last-event-id'] ?? url.searchParams.get('after');
      streams.connect(id, res, typeof last === 'string' ? last : undefined,
        agent.activeTurnId(id) ?? pipeline.activeTurnId(id) ?? dag?.activeTurnId(id), compact);
      return true;
    }
    if (method === 'GET' && action === 'usage') {
      store.session(id);
      send(res, taskUsage.list(id));
      return true;
    }
    if (action === 'queue') {
      if (method === 'GET') {
        store.session(id);
        send(res, queues.get(id));
        return true;
      }
      if (method === 'POST') {
        const input = await readBody(req, schemas.message);
        const { workspaceId } = store.session(id);
        assertSessionNotDeleting(id, workspaceId);
        send(res, queues.add(id, input));
        return true;
      }
      if (method === 'PATCH') {
        const input = await readBody(req, schemas.queueEdit);
        const { workspaceId } = store.session(id);
        assertSessionNotDeleting(id, workspaceId);
        send(res, queues.edit(id, input));
        return true;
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
            externalSessions.verifyResume(id, target, externalSessionId, cwd, shutdownSignal, {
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
      send(res, { turnId: started.turnId, accepted: started.accepted });
      return true;
    }
    if (method === 'POST' && action === 'guidance') {
      const input = await readBody(req, schemas.guidance);
      assertSessionAvailable(id);
      send(res, await queues.guide(id, input));
      return true;
    }
    if (method === 'POST' && action === 'harness') {
      const input = await readBody(req, switchSessionHarnessSchema);
      assertSessionAvailable(id);
      const switched = agent.switchHarness(id, input);
      send(res, enrichSessionCost ? { ...switched, session: enrichSessionCost(switched.session) } : switched);
      return true;
    }
    if (method === 'POST' && action === 'compact') {
      const input = await readBody(req, schemas.compact);
      assertSessionAvailable(id);
      const compacted = await agent.compactSession(id, input);
      send(res, attachSessionCostStats ? { ...compacted, stats: attachSessionCostStats(id, compacted.stats) } : compacted);
      return true;
    }
    if (method === 'POST' && action === 'abort') {
      // 旧客户端不带请求体；新版带上预期轮次，迟到的停止不会波及后来启动的轮次。
      const { turnId } = await readBody(req, schemas.sessionAbort);
      store.session(id);
      const activeTurn = agent.activeTurnId(id) ?? pipeline.activeTurnId(id) ?? dag?.activeTurnId(id);
      // 主 Agent 已结束而后台 Worker 仍在运行：这些 Worker 所属的轮次同样可以被停止。
      if (turnId && activeTurn !== turnId && !(!activeTurn && agent.hasBackgroundTasks(id, turnId))) {
        throw new ApiError(40901, '当前轮次已变化，没有发送停止请求', 'TURN_CHANGED');
      }
      if (pipeline.hasActiveRun(id)) {
        ctx.desktop?.abortSession(id);
        await pipeline.abortSessionRuns(id);
        send(res, { aborted: true });
        return true;
      }
      if (dag?.hasActiveRun(id)) {
        ctx.desktop?.abortSession(id);
        await dag.abortSessionRuns(id);
        send(res, { aborted: true });
        return true;
      }
      ctx.desktop?.abortSession(id);
      send(res, { aborted: await agent.abort(id) });
      return true;
    }
    if (action === 'turn-input' && method === 'GET') { send(res, turnInput.snapshot(id)); return true; }
    if (action === 'turn-input' && method === 'POST' && count === 3) {
      send(res, await turnInput.stopAndSend(id, await readBody(req, schemas.stopAndSend)));
      return true;
    }
  }
  if (id && action === 'tasks' && nested && operation === 'draft' && count === 5 && method === 'GET') {
    send(res, await orchestrator.draftPreview(id, nested));
    return true;
  }
  if (id && action === 'tasks' && nested && count === 5 && method === 'POST') {
    if (operation === 'draft') {
      const input = await readBody(req, draftSubmitSchema);
      assertSessionAvailable(id);
      send(res, await orchestrator.draftSubmit(id, nested, input));
      return true;
    }
    if (operation === 'merge') {
      const { force, confirmation } = await readBody(req, mergeTaskSchema);
      assertSessionAvailable(id);
      send(res, await orchestrator.mergeTask(id, nested, force === true, confirmation));
      return true;
    }
    if (operation === 'cancel') {
      await readBody(req, emptyBodySchema);
      assertSessionAvailable(id);
      send(res, await orchestrator.cancelSessionTask(id, nested));
      return true;
    }
    if (operation === 'discard') {
      await readBody(req, emptyBodySchema);
      assertSessionAvailable(id);
      send(res, await orchestrator.discardTask(id, nested));
      return true;
    }
  }
  if (id && action === 'browser' && method === 'POST') {
    if (count === 4 && nested === 'open') {
      const { url: targetUrl, mode } = await readBody(req, browserOpenSchema);
      send(res, await browser.open(id, targetUrl, mode));
      return true;
    }
    if (count === 4 && nested === 'observe') {
      const { mode } = await readBody(req, browserObserveSchema);
      send(res, await browser.observe(id, mode));
      return true;
    }
    if (count === 4 && nested === 'act') { send(res, await browser.act(id, await readBody(req, browserActSchema))); return true; }
    if (count === 4 && nested === 'visibility') {
      const { visible } = await readBody(req, browserVisibilitySchema);
      send(res, await browser.setVisibility(id, visible));
      return true;
    }
    if (count === 4 && nested === 'close') {
      await readBody(req, emptyBodySchema);
      send(res, await browser.closePage(id));
      return true;
    }
    if (count === 5 && nested === 'handoff' && operation === 'resolve') {
      const { action: resolveAction } = await readBody(req, browserResolveSchema);
      send(res, await browser.resolve(id, resolveAction));
      return true;
    }
  }

  return handleSessionFilesRoutes({
    ...ctx,
    recordSnapshot: (sessionId, turnId, snapshot, source) => agent.recordSnapshot(sessionId, turnId, snapshot, source),
    withFileTargetLock: (sessionId, target, fn) => agent.withFileTargetLock(sessionId, target, fn),
    revertTurn: (sessionId, turnId, force, confirmation) => agent.revertTurn(sessionId, turnId, force, confirmation),
    revertCheckpoint: (sessionId, checkpointId, input) => agent.revertCheckpoint(sessionId, checkpointId, input),
  });
}
