import type { Store } from '../storage/db.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { MemoryBudgetSnapshot } from '../shared/project-control.ts';
import {
  buildMemoryBudgetContext, type MemoryBudgetEntry, type MemoryBudgetInput,
} from '../../common/memory-budget.ts';
import { clipContextText } from './context-text.ts';

/** Bot 身份与长期职责提示（上限 2KB）。只作行为指引，不放宽运行时权限上限。 */
export function buildBotIdentityContext(
  store: Pick<Store, 'get'>, _workspaceId: string, botId?: string,
): string {
  if (!botId) return '';
  const bot = store.get<{ name: string; purpose: string; permissionCap: string }>(
    `SELECT name, purpose, permission_cap AS permissionCap FROM bot_profiles
      WHERE id=? AND archived_at IS NULL`, botId,
  );
  if (!bot) return '';
  const capLabel = bot.permissionCap === 'read_only' ? '只读保护' : '标准审批';
  const purpose = bot.purpose.trim();
  const text = purpose
    ? `当前 Bot 身份：${bot.name}（权限上限：${capLabel}）\n长期职责与边界：${purpose}`
    : `当前 Bot 身份：${bot.name}（权限上限：${capLabel}）`;
  return clipContextText(text, 2_048, true);
}

function collectMemoryBudgetInput(
  store: Pick<Store, 'memories' | 'all'>, workspaceId: string, botId?: string,
): MemoryBudgetInput {
  const memories = store.memories(workspaceId);
  // 停用的记忆保留在库里但不再注入；列表已按常驻优先、最近更新排序。
  const active = memories.filter(memory => memory.enabled);
  const make = (scope: 'user' | 'project'): MemoryBudgetEntry[] => active
    .filter(memory => memory.scope === scope)
    .map(memory => ({
      label: scope === 'project' ? '工作空间' : '个人', title: memory.title, content: memory.content,
    }));
  const botMemories = botId ? store.all<{ id: string; kind: string; title: string; content: string }>(
    `SELECT id, kind, title, content FROM bot_memories WHERE bot_id=? AND workspace_id=?
      AND enabled=1 AND obsolete=0 AND archived_at IS NULL AND kind IN ('rule','fact','experience')
      ORDER BY pinned DESC, verified DESC, updated_at DESC`,
    botId, workspaceId,
  ) : [];
  return {
    user: make('user'),
    project: make('project'),
    botRules: botMemories.filter(item => item.kind === 'rule').map(item => ({
      id: item.id, label: 'Bot 规则', title: item.title, content: item.content,
    })),
    botExperience: botMemories.filter(item => item.kind !== 'rule').map(item => ({
      id: item.id, label: 'Bot 经验', title: item.title, content: item.content,
    })),
    botFirst: Boolean(botId),
  };
}

/** Select workspace rules first and read from storage on each new turn or Worker. */
export function buildMemoryContext(
  store: Pick<Store, 'memories' | 'all'> & Partial<Pick<Store, 'run'>>,
  workspaceId: string, botId?: string,
  writer?: Pick<DatabaseWriter, 'enqueue'>,
) {
  const input = collectMemoryBudgetInput(store, workspaceId, botId);
  if (!input.user.length && !input.project.length && !input.botRules.length && !input.botExperience.length) return '';
  const result = buildMemoryBudgetContext(input);
  if (store.run && result.selectedIds.length > 0) {
    const usedAt = new Date().toISOString();
    const threshold = new Date(Date.now() - 60_000).toISOString();
    if (writer) {
      writer.enqueue({
        type: 'touchBotMemoryUsage',
        ids: result.selectedIds,
        usedAt,
        threshold,
      });
    } else {
      store.run(
        `UPDATE bot_memories SET last_used_at=? WHERE id IN (${result.selectedIds.map(() => '?').join(',')})
          AND (last_used_at IS NULL OR last_used_at < ?)`,
        usedAt, ...result.selectedIds, threshold,
      );
    }
  }
  return result.text;
}

/** 返回与 buildMemoryContext 完全同口径的实际注入量与动态经验上限，供 Bot 页面展示。 */
export function buildMemoryBudgetSnapshot(
  store: Pick<Store, 'memories' | 'all'>, workspaceId: string, botId?: string,
): MemoryBudgetSnapshot {
  return buildMemoryBudgetContext(collectMemoryBudgetInput(store, workspaceId, botId)).snapshot;
}
