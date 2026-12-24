import type { IncomingMessage, ServerResponse } from 'node:http';
import type { IdeaIntegration } from '../../integrations/idea/integration.ts';
import { send } from '../http-helpers.ts';

/** 内置 IDEA 集成只接受本机运行时的已鉴权请求。 */
export async function handleIdeaRoutes(input: {
  req: IncomingMessage; res: ServerResponse; method: string | undefined;
  resource: string | undefined; id: string | undefined; count: number;
  idea: IdeaIntegration;
}): Promise<boolean> {
  const { res, method, resource, id, count, idea } = input;
  if (resource !== 'idea') return false;
  if (count === 1 && method === 'GET') {
    send(res, idea.view());
    return true;
  }
  if (count === 2 && id === 'enable' && method === 'POST') {
    await idea.enable();
    send(res, idea.view());
    return true;
  }
  if (count === 2 && id === 'disable' && method === 'POST') {
    await idea.disable();
    send(res, idea.view());
    return true;
  }
  if (count === 2 && id === 'scan' && method === 'POST') {
    send(res, await idea.scan());
    return true;
  }
  return false;
}
