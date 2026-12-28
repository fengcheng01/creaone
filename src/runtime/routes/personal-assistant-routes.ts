import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  assistantDraftCancelSchema,
  assistantDraftConfirmSchema,
  assistantDraftCreateSchema,
  assistantMemoryCreateSchema,
  assistantMemoryPatchSchema,
  assistantProfilePatchSchema,
  assistantProjectTaskCreateSchema,
  assistantTopicCreateSchema,
  assistantTopicEnginePatchSchema,
  assistantWatchCreateSchema,
  assistantWatchPatchSchema,
} from '../../shared/personal-assistant.ts';
import type { PersonalAssistantService } from '../personal-assistant-service.ts';
import { badRequest, readBody, send } from '../http-helpers.ts';

interface PersonalAssistantRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  nested: string | undefined;
  count: number;
  assistant: PersonalAssistantService;
}

/** 处理 /api/assistant/* 全部单助手 HTTP 路由。 */
export async function handlePersonalAssistantRoutes(ctx: PersonalAssistantRouteContext): Promise<boolean> {
  const { req, res, url, method, resource, id, action, nested, count, assistant } = ctx;
  if (resource !== 'assistant') return false;

  // 配置单例：GET/PATCH /api/assistant/profile
  if (id === 'profile' && count === 2) {
    if (method === 'GET') {
      send(res, assistant.getProfile());
      return true;
    }
    if (method === 'PATCH') {
      send(res, assistant.updateProfile(await readBody(req, assistantProfilePatchSchema)));
      return true;
    }
    return false;
  }

  // 当日预算与频率统计：GET /api/assistant/usage
  if (id === 'usage' && count === 2 && method === 'GET') {
    const rawDay = url.searchParams.get('day');
    const date = rawDay ? new Date(`${rawDay}T12:00:00Z`) : undefined;
    if (date && !Number.isFinite(date.getTime())) throw badRequest();
    send(res, assistant.getUsage(date));
    return true;
  }

  // 话题管理：/api/assistant/topics
  if (id === 'topics') {
    if (count === 2 && method === 'GET') {
      send(res, assistant.listTopics());
      return true;
    }
    if (count === 2 && method === 'POST') {
      const input = await readBody(req, assistantTopicCreateSchema);
      send(res, assistant.createTopic(input.title, input.workspaceId));
      return true;
    }
    if (count === 4 && action && nested === 'engine') {
      if (method === 'POST') {
        const input = await readBody(req, assistantTopicEnginePatchSchema);
        send(res, assistant.switchEngine(action, input.scope, input.engine));
        return true;
      }
      if (method === 'DELETE') {
        send(res, assistant.clearTopicEngine(action));
        return true;
      }
    }
    return false;
  }

  // 单一权威记忆：/api/assistant/memories
  if (id === 'memories') {
    if (count === 2 && method === 'GET') {
      send(res, assistant.listMemories({
        scope: url.searchParams.get('scope') || undefined,
        query: url.searchParams.get('q') || undefined,
        includeExpired: url.searchParams.get('includeExpired') === '1',
      }));
      return true;
    }
    if (count === 2 && method === 'POST') {
      send(res, assistant.createMemory(await readBody(req, assistantMemoryCreateSchema)));
      return true;
    }
    if (count === 3 && action === 'search' && method === 'GET') {
      const rawLimit = Number(url.searchParams.get('limit') ?? 20);
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 && rawLimit <= 100 ? rawLimit : 20;
      send(res, assistant.searchMemoriesForContext({
        workspaceId: url.searchParams.get('workspaceId') || null,
        query: url.searchParams.get('q') || undefined,
        limit,
      }));
      return true;
    }
    if (count === 3 && action && method === 'PATCH') {
      send(res, assistant.updateMemory(action, await readBody(req, assistantMemoryPatchSchema)));
      return true;
    }
    if (count === 3 && action && method === 'DELETE') {
      send(res, assistant.deleteMemory(action));
      return true;
    }
    return false;
  }

  // 条件守望与周期计划：/api/assistant/watches
  if (id === 'watches') {
    if (count === 2 && method === 'GET') {
      send(res, assistant.listWatches());
      return true;
    }
    if (count === 2 && method === 'POST') {
      send(res, assistant.createWatch(await readBody(req, assistantWatchCreateSchema)));
      return true;
    }
    if (count === 3 && action && method === 'PATCH') {
      send(res, assistant.updateWatch(action, await readBody(req, assistantWatchPatchSchema)));
      return true;
    }
    if (count === 3 && action && method === 'DELETE') {
      send(res, assistant.deleteWatch(action));
      return true;
    }
    if (count === 4 && action && (nested === 'pause' || nested === 'resume') && method === 'POST') {
      send(res, assistant.updateWatch(action, { enabled: nested === 'resume' }));
      return true;
    }
    return false;
  }

  // 持久化待确认草案：/api/assistant/drafts
  if (id === 'drafts') {
    if (count === 2 && method === 'GET') {
      send(res, assistant.listDrafts(url.searchParams.get('topicId') || undefined));
      return true;
    }
    if (count === 2 && method === 'POST') {
      send(res, assistant.createDraft(await readBody(req, assistantDraftCreateSchema)));
      return true;
    }
    if (count === 4 && action && nested === 'confirm' && method === 'POST') {
      send(res, assistant.confirmDraft(action, await readBody(req, assistantDraftConfirmSchema)));
      return true;
    }
    if (count === 4 && action && nested === 'cancel' && method === 'POST') {
      const input = await readBody(req, assistantDraftCancelSchema);
      send(res, assistant.cancelDraft(action, input.expectedRevision));
      return true;
    }
    return false;
  }

  // 免打扰直连项目任务：POST /api/assistant/project-tasks
  if (id === 'project-tasks' && count === 2 && method === 'POST') {
    send(res, assistant.createProjectTaskDirect(await readBody(req, assistantProjectTaskCreateSchema)));
    return true;
  }

  return false;
}
