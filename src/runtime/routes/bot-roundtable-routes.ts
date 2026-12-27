import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  createRoundtableSchema,
  roundtableControlSchema,
  roundtableCreateTaskSchema,
  roundtableMemberAddSchema,
  roundtableMemberRemoveSchema,
  roundtableMessageSchema,
  updateRoundtableSchema,
} from '../../shared/bot-roundtable.ts';
import type { BotRoundtableService } from '../bot-roundtable.ts';
import { readBody, send } from '../http-helpers.ts';

const confirmArtifactSchema = z.object({
  confirmed: z.boolean().default(true),
}).strict();

interface BotRoundtableRouteContext {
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
  botRoundtable: BotRoundtableService;
}

export async function handleBotRoundtableRoutes(context: BotRoundtableRouteContext): Promise<boolean> {
  const { req, res, url, method, resource, id, action, nested, operation, count, botRoundtable } = context;
  if (resource !== 'bot-roundtables') return false;

  if (count === 1 && method === 'GET') {
    const workspaceId = url.searchParams.get('workspaceId') || undefined;
    const includeArchived = url.searchParams.get('includeArchived') === '1';
    send(res, botRoundtable.list(workspaceId, includeArchived));
    return true;
  }
  if (count === 1 && method === 'POST') {
    send(res, await botRoundtable.create(await readBody(req, createRoundtableSchema)));
    return true;
  }
  if (count === 2 && id && method === 'GET') {
    send(res, botRoundtable.detail(id));
    return true;
  }
  if (count === 2 && id && method === 'PATCH') {
    send(res, await botRoundtable.update(id, await readBody(req, updateRoundtableSchema)));
    return true;
  }
  if (count === 3 && id && action === 'members' && method === 'POST') {
    send(res, await botRoundtable.addOrReplaceMember(id, await readBody(req, roundtableMemberAddSchema)));
    return true;
  }
  if (count === 4 && id && action === 'members' && nested && method === 'DELETE') {
    const newHostBotId = url.searchParams.get('newHostBotId') || undefined;
    const rawRev = url.searchParams.get('expectedRevision');
    const expectedRevision = rawRev ? Number(rawRev) : undefined;
    const parsed = roundtableMemberRemoveSchema.parse({
      ...(newHostBotId ? { newHostBotId } : {}),
      ...(expectedRevision && Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
    });
    send(res, await botRoundtable.removeMember(id, nested, parsed));
    return true;
  }
  if (count === 3 && id && action === 'messages' && method === 'POST') {
    send(res, await botRoundtable.sendMessage(id, await readBody(req, roundtableMessageSchema)));
    return true;
  }
  if (count === 3 && id && action === 'control' && method === 'POST') {
    send(res, await botRoundtable.control(id, await readBody(req, roundtableControlSchema)));
    return true;
  }
  if (count === 5 && id && action === 'turns' && nested && method === 'POST') {
    if (operation === 'retry') {
      send(res, await botRoundtable.retryTurn(id, nested));
      return true;
    }
    if (operation === 'skip') {
      send(res, await botRoundtable.skipTurn(id, nested));
      return true;
    }
  }
  if (count === 5 && id && action === 'artifacts' && nested && method === 'POST') {
    if (operation === 'confirm') {
      const body = await readBody(req, confirmArtifactSchema);
      send(res, await botRoundtable.confirmArtifact(id, nested, body.confirmed));
      return true;
    }
    if (operation === 'export') {
      send(res, botRoundtable.exportArtifact(id, nested));
      return true;
    }
    if (operation === 'create-task') {
      send(res, await botRoundtable.createTaskFromArtifact(id, nested, await readBody(req, roundtableCreateTaskSchema)));
      return true;
    }
  }
  return false;
}
