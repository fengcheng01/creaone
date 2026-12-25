import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  TASK_HISTORY_QUERY_MAX, isTaskHistoryIssue, isTaskHistoryRange, isTaskHistoryStatus, normalizeTaskHistoryQuery,
  parseTaskHistoryCursor,
} from '../../../common/task-history.ts';
import {
  checkWorkspaceProjectActionsSchema, saveWorkspaceProjectActionsSchema, schemas,
} from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import type { Store } from '../../storage/db.ts';
import {
  checkProjectActionsEnvironment, detectHostJavaAndMaven, projectActionPresets, validateProjectActionModule,
} from '../../tools/project-actions.ts';
import type { ProjectActionExecutor } from '../../tools/project-actions.ts';
import { badRequest, readBody, send } from '../http-helpers.ts';
import type { DatabaseWriter } from '../../storage/database-writer.ts';
import type { PermissionGate } from '../permission-gate.ts';
import type { TaskUsageTracker } from '../task-usage.ts';
import type { DagWorkflowEngine } from '../workflow-dag-engine.ts';
import type { WorkflowPipelineEngine } from '../workflow-pipeline.ts';

export interface ActivityWorkspaceRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  nested: string | undefined;
  count: number;
  store: Store;
  writer?: DatabaseWriter;
  gate: PermissionGate;
  taskUsage: TaskUsageTracker;
  pipeline: WorkflowPipelineEngine;
  dag: DagWorkflowEngine | undefined;
  projectActionExecutor: ProjectActionExecutor | undefined;
  shutdownSignal: AbortSignal;
  deletingWorkspaces: Set<string>;
  deletingSessions: Set<string>;
  updatingVersions: Set<string>;
  isSessionActive: (sessionId: string) => boolean;
  forgetAgentSessions: (sessionIds: string[], onDelete: () => void) => Promise<void>;
  forgetSession: (sessionId: string) => Promise<void>;
}

/** 处理实时活动投影、任务历史查询/导出与工作空间管理路由。 */
export async function handleActivityWorkspaceRoutes(ctx: ActivityWorkspaceRouteContext): Promise<boolean> {
  const {
    req, res, url, method, resource, id, action, nested, count,
    store, writer, gate, taskUsage, pipeline, dag, projectActionExecutor, shutdownSignal,
    deletingWorkspaces, deletingSessions, updatingVersions,
    isSessionActive, forgetAgentSessions, forgetSession,
  } = ctx;

  if (method === 'GET' && resource === 'activity' && count === 1) {
    send(res, store.sessionActivity(gate.listPending(), url.searchParams.get('metrics') === '1'
      ? (sid, tid) => taskUsage.activeElapsed(sid, tid) : undefined, dag?.pendingApprovalTargets()));
    return true;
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
    if (writer) await writer.flush();
    const exported = store.taskHistoryCsv(range, Date.now(), query, status, issue);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="creaone-task-history-${range}.csv"`,
      'Cache-Control': 'no-store',
      'Access-Control-Expose-Headers': 'X-Creaone-Export-Records, X-Creaone-Export-Truncated, X-Creaone-Export-Generated-At',
      'X-Creaone-Export-Records': String(exported.records),
      'X-Creaone-Export-Truncated': exported.truncated ? '1' : '0',
      'X-Creaone-Export-Generated-At': exported.generatedAt,
    });
    res.end(exported.csv);
    return true;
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
    if (writer) await writer.flush();
    const before = url.searchParams.get('before');
    if (before === null) {
      send(res, store.taskHistory(range, Date.now(), undefined, query, status, issue));
      return true;
    }
    const cursor = parseTaskHistoryCursor(before);
    if (!cursor || cursor.range !== range || cursor.query !== query
      || cursor.status !== status || cursor.issue !== issue) throw badRequest();
    send(res, store.taskHistory(range, cursor.at, cursor, query, status, issue));
    return true;
  }

  if (resource === 'workspaces') {
    if (count === 1 && method === 'GET') { send(res, store.workspaces()); return true; }
    if (count === 1 && method === 'POST') {
      const input = await readBody(req, schemas.workspace);
      send(res, writer ? await writer.run({ type: 'createWorkspace', input }) : store.createWorkspace(input));
      return true;
    }
    if (count === 2 && id === 'order' && method === 'PATCH') {
      const { ids } = await readBody(req, schemas.workspaceOrder);
      send(res, store.reorderWorkspaces(ids));
      return true;
    }
    if (id && action === 'project-actions') {
      if (count === 3 && (method === 'GET' || method === 'PATCH')) {
        const { kind, rootPath } = store.workspace(id);
        if (method === 'PATCH') {
          if (kind !== 'coding' || !rootPath) throw new ApiError(40001, '仅编码工作空间支持项目验证配置');
          const input = await readBody(req, saveWorkspaceProjectActionsSchema);
          validateProjectActionModule(rootPath, input.modulePath ?? '');
          if (writer) await writer.run({ type: 'saveWorkspaceProjectActions', id, input });
          else store.saveWorkspaceProjectActions(id, input);
        }
        const config = store.getWorkspaceProjectActions(id);
        const detected = await detectHostJavaAndMaven(rootPath, shutdownSignal, projectActionExecutor);
        send(res, { config, presets: projectActionPresets(config, rootPath), detected });
        return true;
      }
      if (count === 4 && nested === 'check' && method === 'POST') {
        const { rootPath } = store.workspace(id);
        const input = await readBody(req, checkWorkspaceProjectActionsSchema);
        const config = store.getWorkspaceProjectActions(id);
        send(res, await checkProjectActionsEnvironment(rootPath, { ...config, ...input }, shutdownSignal, projectActionExecutor));
        return true;
      }
    }
    if (count === 2 && method === 'DELETE' && id) {
      if (deletingWorkspaces.has(id)) throw new ApiError(40301, '该工作空间正在删除');
      store.workspace(id);
      const sessions = store.sessions(id);
      if (sessions.some(({ id: sid }) => deletingSessions.has(sid) || updatingVersions.has(sid) ||
        (isSessionActive(sid) && !pipeline.hasActiveRun(sid) && !dag?.hasActiveRun(sid)))) {
        throw new ApiError(40301, '请先停止该工作空间中的任务');
      }
      deletingWorkspaces.add(id);
      try {
        await Promise.all(sessions.map(async session => {
          await Promise.all([pipeline.abortSessionRuns(session.id), dag?.abortSessionRuns(session.id)]);
        }));
        await forgetAgentSessions(sessions.map(session => session.id), () => store.deleteWorkspace(id));
        await Promise.all(sessions.map(session => forgetSession(session.id)));
        send(res, { deleted: true });
        return true;
      } finally {
        deletingWorkspaces.delete(id);
      }
    }
  }

  return false;
}
