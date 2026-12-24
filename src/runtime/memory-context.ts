import type { Store } from '../storage/db.ts';
import { clipContextText } from './context-text.ts';

const memoryBudget = 12_000;
const bucketBudgets = { user: 3_000, project: 3_500, botRule: 2_000 } as const;

function take(lines: string[], entries: Array<{ label: string; title: string; content: string }>,
  budget: number, separatorBytes: number) {
  let used = 0;
  for (const entry of entries) {
    const room = budget - used - separatorBytes;
    if (room < 24) break;
    const line = clipContextText(entry.label + ' · ' + entry.title + '\n' + entry.content, room, true);
    lines.push(line);
    used += Buffer.byteLength(line) + separatorBytes;
  }
  return used;
}

/** Bot 身份与长期职责提示（上限 2KB）。只作行为指引，不放宽运行时权限上限。 */
export function buildBotIdentityContext(
  store: Pick<Store, 'get'>, workspaceId: string, botId?: string,
): string {
  if (!botId) return '';
  const bot = store.get<{ name: string; purpose: string; permissionCap: string }>(
    `SELECT name, purpose, permission_cap AS permissionCap FROM bot_profiles
      WHERE id=? AND workspace_id=? AND archived_at IS NULL`, botId, workspaceId,
  );
  if (!bot) return '';
  const capLabel = bot.permissionCap === 'read_only' ? '只读保护' : '标准审批';
  const purpose = bot.purpose.trim();
  const text = purpose
    ? `当前 Bot 身份：${bot.name}（权限上限：${capLabel}）\n长期职责与边界：${purpose}`
    : `当前 Bot 身份：${bot.name}（权限上限：${capLabel}）`;
  return clipContextText(text, 2_048, true);
}

/** Select workspace rules first and read from storage on each new turn or Worker. */
export function buildMemoryContext(store: Pick<Store, 'memories' | 'all'>, workspaceId: string, botId?: string) {
  const memories = store.memories(workspaceId);
  // 停用的记忆保留在库里但不再注入；列表已按常驻优先、最近更新排序。
  const active = memories.filter(memory => memory.enabled);
  const lines = ['会话记忆：'];
  const separator = 2;
  const make = (scope: 'user' | 'project') => active.filter(memory => memory.scope === scope).map(memory => ({
    label: scope === 'project' ? '工作空间' : '个人', title: memory.title, content: memory.content,
  }));
  const botMemories = botId ? store.all<{ kind: string; title: string; content: string }>(
    `SELECT kind, title, content FROM bot_memories WHERE bot_id=? AND workspace_id=?
      AND enabled=1 AND obsolete=0 AND kind IN ('rule','fact','experience')
      ORDER BY pinned DESC, verified DESC, updated_at DESC`,
    botId, workspaceId,
  ) : [];
  if (!active.length && !botMemories.length) return '';
  // 有 Bot 身份时遵循定稿方案顺序（用户硬规则 > 项目共享 > Bot 规则 > Bot 经验）；
  // 普通会话与无 Bot 的编排 Worker 保留既有契约顺序（工作空间规则优先于个人记忆）。
  let userUsed = 0;
  let projectUsed = 0;
  if (botId) {
    userUsed = take(lines, make('user'), bucketBudgets.user, separator);
    projectUsed = take(lines, make('project'), bucketBudgets.project, separator);
  } else {
    projectUsed = take(lines, make('project'), bucketBudgets.project, separator);
    userUsed = take(lines, make('user'), bucketBudgets.user, separator);
  }
  const rules = botMemories.filter(item => item.kind === 'rule').map(item => ({
    label: 'Bot 规则', title: item.title, content: item.content,
  }));
  const experiences = botMemories.filter(item => item.kind !== 'rule').map(item => ({
    label: 'Bot 经验', title: item.title, content: item.content,
  }));
  const ruleUsed = take(lines, rules, bucketBudgets.botRule, separator);
  const remaining = Math.max(0, memoryBudget - Buffer.byteLength(lines[0]) - userUsed - projectUsed - ruleUsed);
  take(lines, experiences, remaining, separator);
  return lines.join('\n\n');
}
