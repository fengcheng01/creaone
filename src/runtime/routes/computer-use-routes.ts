import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  computerUseConfigPatchSchema, computerUseHandoffResolveSchema, computerUseRefreshPermissionsSchema,
  computerUseStopSchema, emptyBodySchema,
} from '../../shared/contract.ts';
import type { DesktopControlManager } from '../../integrations/computer-use/manager.ts';
import type { Store } from '../../storage/db.ts';
import { readBody, send } from '../http-helpers.ts';

export interface ComputerUseRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  nested: string | undefined;
  count: number;
  desktop: DesktopControlManager;
  store: Store;
}

/**
 * 电脑操作设置与会话状态入口，只接受本机运行时的已鉴权请求。
 * 这里只做配置、停止、清除授权、自检与人工接管交还；读取窗口与执行动作一律经工具和审批入口。
 */
export async function handleComputerUseRoutes(ctx: ComputerUseRouteContext): Promise<boolean> {
  const { req, res, method, resource, id, action, nested, count, desktop, store } = ctx;
  if (resource !== 'computer-use') return false;
  if (count === 1 && method === 'GET') {
    send(res, await desktop.view());
    return true;
  }
  if (count === 1 && method === 'PATCH') {
    const patch = await readBody(req, computerUseConfigPatchSchema);
    await desktop.patchConfig(patch);
    send(res, await desktop.view());
    return true;
  }
  if (count === 2 && method === 'POST') {
    if (id === 'stop') {
      // 指定会话时只停该会话的电脑操作；不指定时停止所有会话正在进行的操作。
      const input = await readBody(req, computerUseStopSchema);
      if (input.sessionId) {
        store.session(input.sessionId);
        send(res, await desktop.stopSession(input.sessionId, '用户在设置中停止了电脑操作'));
      } else {
        send(res, await desktop.stopAll('用户在设置中停止了电脑操作'));
      }
      return true;
    }
    if (id === 'clear-grants') {
      await readBody(req, emptyBodySchema);
      await desktop.revokeAll();
      send(res, await desktop.view());
      return true;
    }
    if (id === 'quarantine') {
      await readBody(req, emptyBodySchema);
      send(res, { acknowledged: desktop.acknowledgeQuarantine() });
      return true;
    }
    if (id === 'diagnostics') {
      await readBody(req, emptyBodySchema);
      send(res, await desktop.diagnose());
      return true;
    }
  }
  if (count === 3 && id === 'permissions' && action === 'refresh' && method === 'POST') {
    const input = await readBody(req, computerUseRefreshPermissionsSchema);
    if (input.sessionId) store.session(input.sessionId);
    send(res, await desktop.refreshPermissions(input));
    return true;
  }
  if (id === 'sessions' && action) {
    store.session(action);
    if (count === 3 && method === 'GET') {
      send(res, desktop.publicState(action));
      return true;
    }
    if (count === 4 && nested === 'handoff' && method === 'POST') {
      const input = await readBody(req, computerUseHandoffResolveSchema);
      send(res, desktop.resolveHandoff(action, input.action));
      return true;
    }
    if (count === 4 && nested === 'revoke' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      send(res, await desktop.revokeSession(action));
      return true;
    }
  }
  return false;
}
