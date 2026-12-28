import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  projectTaskAcceptSchema,
  projectTaskArchiveSchema,
  projectTaskAssignSchema,
  projectTaskCancelSchema,
  projectTaskCreateSchema,
  projectTaskPatchSchema,
  projectTaskReassignSchema,
  projectTaskReworkSchema,
  projectTaskStartSchema,
  projectTaskVerifySchema,
} from '../../shared/project-control.ts';
import { ApiError } from '../../shared/errors.ts';
import type { ProjectControlService } from '../project-control.ts';
import { badRequest, readBody, send } from '../http-helpers.ts';

interface ProjectControlRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  nested: string | undefined;
  operation: string | undefined;
  count: number;
  projectControl: ProjectControlService;
}

/** 纯项目任务与执行记录 HTTP 路由（旧 /api/bots 路由已彻底下线）。 */
export async function handleProjectControlRoutes(context: ProjectControlRouteContext): Promise<boolean> {
  const { req, res, url, method, resource, id, action, count, projectControl } = context;

  if (resource === 'project-tasks') {
    if (count === 1 && method === 'GET') {
      const status = url.searchParams.get('status') || undefined;
      if (status && !['todo', 'queued', 'in_progress', 'waiting_approval', 'pending_acceptance', 'done', 'failed',
        'cancelled', 'stopping_for_reassign'].includes(status)) throw badRequest();
      const rawLimit = Number(url.searchParams.get('limit') ?? 50);
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 && rawLimit <= 100 ? rawLimit : 50;
      send(res, projectControl.tasks({
        workspaceId: url.searchParams.get('workspaceId') || undefined,
        status, query: url.searchParams.get('q') || undefined,
        limit, before: url.searchParams.get('before') || undefined,
      }));
      return true;
    }
    if (count === 1 && method === 'POST') {
      send(res, await projectControl.createTask(await readBody(req, projectTaskCreateSchema)));
      return true;
    }
    if (count === 2 && id && method === 'GET') {
      send(res, projectControl.task(id));
      return true;
    }
    if (count === 2 && id && method === 'PATCH') {
      const input = await readBody(req, projectTaskPatchSchema);
      const rawRevision = req.headers['if-match'] ?? url.searchParams.get('expectedRevision');
      const expectedRevision = Number(Array.isArray(rawRevision) ? rawRevision[0] : rawRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 1) throw badRequest();
      send(res, await projectControl.updateTask(id, input, expectedRevision));
      return true;
    }
    if (count === 3 && id && action && method === 'POST') {
      if (action === 'assign') {
        send(res, await projectControl.assignTask(id, await readBody(req, projectTaskAssignSchema)));
        return true;
      }
      if (action === 'reassign') {
        send(res, await projectControl.reassignTask(id, await readBody(req, projectTaskReassignSchema)));
        return true;
      }
      if (action === 'start') {
        const input = await readBody(req, projectTaskStartSchema);
        const task = projectControl.task(id);
        if (task.assigneeKind === 'none' || !task.assigneeId) throw new ApiError(40001, '请先为任务指定 Agent');
        send(res, await projectControl.assignTask(id, {
          ...input,
          assigneeKind: 'agent',
          assigneeId: task.assigneeId,
          linkedSessionId: task.linkedSessionId ?? undefined,
        }));
        return true;
      }
      if (action === 'verify') {
        send(res, await projectControl.verifyTask(id, await readBody(req, projectTaskVerifySchema)));
        return true;
      }
      if (action === 'archive') {
        const input = await readBody(req, projectTaskArchiveSchema);
        send(res, await projectControl.archiveTask(id, input.expectedRevision));
        return true;
      }
      if (action === 'accept') {
        send(res, await projectControl.acceptTask(id, await readBody(req, projectTaskAcceptSchema)));
        return true;
      }
      if (action === 'rework') {
        const input = await readBody(req, projectTaskReworkSchema);
        send(res, await projectControl.reworkTask(id, input.expectedRevision, input.reason));
        return true;
      }
      if (action === 'cancel') {
        const input = await readBody(req, projectTaskCancelSchema);
        send(res, await projectControl.cancelTask(id, input.expectedRevision, input.reason));
        return true;
      }
    }
    return false;
  }

  if (resource === 'execution-runs' && count === 1 && method === 'GET') {
    const rawLimit = Number(url.searchParams.get('limit') ?? 50);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 && rawLimit <= 200 ? rawLimit : 50;
    send(res, projectControl.runs({
      taskId: url.searchParams.get('taskId') || undefined,
      watchId: url.searchParams.get('watchId') || undefined,
      sessionId: url.searchParams.get('sessionId') || undefined,
      status: url.searchParams.get('status') || undefined,
      workspaceId: url.searchParams.get('workspaceId') || undefined,
      limit,
      before: url.searchParams.get('before') || undefined,
    }));
    return true;
  }
  return false;
}
