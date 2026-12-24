import type { HostBridge, Input, McpServer } from '../../shared/contract.ts';
import type { Store } from '../../storage/db.ts';
import { IDEA_BUILTIN_MCP_ID } from './types.ts';

const IDEA_NAME = /^(?:(?:my|local)\s+)?(?:intellij(?:\s+idea)?|idea|jetbrains)(?:[-_ ].*)?$/iu;
const IDEA_CONNECTION = /idea-mcp-bridge\.mjs|\/idea-mcp(?:\/|$|\?)/iu;

function matchesIdea(name: string | undefined, args: readonly string[] | undefined, url: string | undefined) {
  return Boolean(name && IDEA_NAME.test(name.trim())) ||
    Boolean(args?.some(value => IDEA_CONNECTION.test(value))) ||
    Boolean(url && IDEA_CONNECTION.test(url));
}

/** 只用于识别已有手动 IDEA 配置；内置记录永远不参与手动冲突判断。 */
export function isManualIdeaMcp(store: Store, host: HostBridge, server: McpServer) {
  if (server.id === IDEA_BUILTIN_MCP_ID) return false;
  try {
    const connection = store.mcpConnection(server, host);
    return matchesIdea(server.name, connection.args, connection.url);
  } catch {
    return Boolean(IDEA_NAME.test(server.name.trim()));
  }
}

/** 按保存后的有效开关判断一次新增或编辑是否会与已启用的内置服务并存。 */
export function isEnablingManualIdeaMcp(store: Store, host: HostBridge, input: Input<'mcp'>) {
  if (input.id === IDEA_BUILTIN_MCP_ID) return false;
  let old: McpServer | undefined;
  if (input.id) {
    try { old = store.mcpServer(input.id); }
    catch { /* 新记录不存在旧配置。 */ }
  }
  const enabled = input.enabled ?? old?.enabled ?? true;
  if (!enabled) return false;
  let previous: ReturnType<Store['mcpConnection']> | undefined;
  if (old && (!input.args && !input.url || !IDEA_NAME.test(input.name.trim()))) {
    try { previous = store.mcpConnection(old, host); }
    catch { /* 配置损坏时仍按新输入识别，不阻断正常修复。 */ }
  }
  return matchesIdea(
    input.name,
    input.args ?? previous?.args,
    input.url ?? previous?.url,
  );
}
