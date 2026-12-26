import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BOT_TEMPLATES,
  botArchiveSchema,
  botConsultSchema,
  botDelegateSchema,
  botMemoryPatchSchema,
  botMemorySchema,
  botProfilePatchSchema,
  botProfileSchema,
  botSchedulePatchSchema,
  botScheduleDraftRequestSchema,
  botScheduleSchema,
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

export async function handleProjectControlRoutes(context: ProjectControlRouteContext): Promise<boolean> {
  const { req, res, url, method, resource, id, action, nested, operation, count, projectControl } = context;

  if (resource === 'bots') {
    if (count === 1 && method === 'GET') {
      send(res, projectControl.bots(url.searchParams.get('workspaceId') || undefined));
      return true;
    }
    if (count === 1 && method === 'POST') {
      send(res, await projectControl.createBot(await readBody(req, botProfileSchema)));
      return true;
    }
    if (count === 2 && id === 'templates' && method === 'GET') {
      send(res, BOT_TEMPLATES);
      return true;
    }
    if (count === 2 && id && method === 'GET') {
      send(res, projectControl.bot(id));
      return true;
    }
    if (count === 3 && id === 'by-session' && action && method === 'GET') {
      send(res, projectControl.botBySession(action));
      return true;
    }
    if (count === 2 && id && method === 'PATCH') {
      send(res, await projectControl.updateBot(id, await readBody(req, botProfilePatchSchema)));
      return true;
    }
    if (count === 3 && id && action === 'memory-budget' && method === 'GET') {
      send(res, projectControl.botMemoryBudget(id));
      return true;
    }
    if (count === 3 && id && action === 'archive' && method === 'POST') {
      const input = await readBody(req, botArchiveSchema);
      send(res, await projectControl.archiveBot(id, input.expectedRevision));
      return true;
    }
    if (count === 3 && id && action === 'consult' && method === 'POST') {
      send(res, await projectControl.consultBot(id, await readBody(req, botConsultSchema)));
      return true;
    }
    if (count === 3 && id && action === 'delegate' && method === 'POST') {
      send(res, await projectControl.delegateBotTask(id, await readBody(req, botDelegateSchema)));
      return true;
    }
    if (count === 3 && id && action === 'usage' && method === 'GET') {
      const rawDay = url.searchParams.get('day');
      const date = rawDay ? new Date(`${rawDay}T12:00:00Z`) : new Date();
      if (!Number.isFinite(date.getTime())) throw badRequest();
      send(res, projectControl.botUsage(id, date));
      return true;
    }
    if (count === 4 && id && action === 'chat' && method === 'POST') {
      if (nested === 'open') send(res, await projectControl.openBotChat(id));
      else if (nested === 'new') send(res, await projectControl.newBotChat(
        id, url.searchParams.get('title') || undefined, url.searchParams.get('workspaceId') || undefined,
      ));
      else return false;
      return true;
    }
    if (id && action === 'memories') {
      if (count === 3 && method === 'GET') {
        send(res, projectControl.botMemories(id, url.searchParams.get('workspaceId') || undefined,
          url.searchParams.get('includeDisabled') === '1'));
        return true;
      }
      if (count === 3 && method === 'POST') {
        send(res, await projectControl.createBotMemory(id, await readBody(req, botMemorySchema)));
        return true;
      }
      if (count === 4 && nested && method === 'PATCH') {
        send(res, await projectControl.updateBotMemory(nested, await readBody(req, botMemoryPatchSchema), id));
        return true;
      }
      if (count === 4 && nested === 'suggestions' && method === 'GET') {
        send(res, projectControl.botMemorySuggestions(id));
        return true;
      }
      if (count === 4 && nested && method === 'DELETE') {
        send(res, await projectControl.deleteBotMemory(nested, id));
        return true;
      }
    }
    if (id && action === 'schedules') {
      if (count === 3 && method === 'GET') {
        send(res, projectControl.schedules(id));
        return true;
      }
      if (count === 3 && method === 'POST') {
        send(res, await projectControl.createSchedule(id, await readBody(req, botScheduleSchema)));
        return true;
      }
      if (count === 4 && nested && method === 'PATCH') {
        send(res, await projectControl.updateSchedule(nested, await readBody(req, botSchedulePatchSchema), id));
        return true;
      }
      if (count === 4 && nested && method === 'DELETE') {
        send(res, await projectControl.deleteSchedule(nested, id));
        return true;
      }
      if (count === 4 && nested === 'draft' && method === 'POST') {
        send(res, await projectControl.draftSchedule(id, await readBody(req, botScheduleDraftRequestSchema)));
        return true;
      }
      if (count === 5 && nested && method === 'POST' && operation === 'run-now') {
        send(res, await projectControl.runScheduleNow(nested, id));
        return true;
      }
      if (count === 5 && nested && method === 'POST' && (operation === 'pause' || operation === 'resume')) {
        send(res, await projectControl.updateSchedule(nested, { enabled: operation === 'resume' }, id));
        return true;
      }
    }
    return false;
  }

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
        if (task.assigneeKind === 'none' || !task.assigneeId) throw new ApiError(40001, '请先为任务指定 Agent 或 Bot');
        send(res, await projectControl.assignTask(id, {
          ...input,
          assigneeKind: task.assigneeKind,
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
      botId: url.searchParams.get('botId') || undefined,
      taskId: url.searchParams.get('taskId') || undefined,
      scheduleId: url.searchParams.get('scheduleId') || undefined,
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
