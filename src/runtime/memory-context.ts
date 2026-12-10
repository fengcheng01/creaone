import type { Store } from '../storage/db.ts';
import { clipContextText } from './context-text.ts';

const memoryBudget = 12_000;

/** Select workspace rules first and read from storage on each new turn or Worker. */
export function buildMemoryContext(store: Pick<Store, 'memories'>, workspaceId: string) {
  const memories = store.memories(workspaceId);
  // 停用的记忆保留在库里但不再注入；列表已按常驻优先、最近更新排序。
  const active = memories.filter(memory => memory.enabled);
  if (!active.length) return '';
  const lines = ['会话记忆：'];
  let remaining = memoryBudget - Buffer.byteLength(lines[0]);
  for (const scope of ['project', 'user'] as const) {
    for (const memory of active) {
      if (memory.scope !== scope) continue;
      if (remaining < 12) break;
      const label = scope === 'project' ? '工作空间' : '个人';
      const item = clipContextText(label + ' · ' + memory.title + '\n' + memory.content, remaining - 2, true);
      lines.push(item);
      remaining -= Buffer.byteLength(item) + 2;
    }
  }
  return lines.join('\n\n');
}
