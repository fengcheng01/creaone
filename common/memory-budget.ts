import type { MemoryBudgetBucket, MemoryBudgetSnapshot } from '../src/shared/project-control.ts';
import { clipContextText } from './context-text.ts';

/** 记忆上下文总预算与固定桶上限；Bot 经验桶使用扣除实际已注入内容后的动态剩余额度。 */
export const MEMORY_CONTEXT_BUDGET = 12_000;
export const MEMORY_BUCKET_BUDGETS = { user: 3_000, project: 3_500, botRule: 2_000 } as const;
export const MEMORY_HEADER = '会话记忆：';
export const MEMORY_SEPARATOR_BYTES = 2;

export interface MemoryBudgetEntry {
  id?: string;
  label: string;
  title: string;
  content: string;
}

export interface MemoryBudgetInput {
  user: MemoryBudgetEntry[];
  project: MemoryBudgetEntry[];
  botRules: MemoryBudgetEntry[];
  botExperience: MemoryBudgetEntry[];
  /** 有 Bot 身份时按用户 > 项目 > Bot 规则顺序注入；普通会话沿用项目 > 用户顺序。 */
  botFirst: boolean;
}

export interface MemoryBudgetComputation {
  text: string;
  snapshot: MemoryBudgetSnapshot;
  selectedIds: string[];
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function take(lines: string[], entries: MemoryBudgetEntry[], budget: number, separatorBytes: number,
  selectedIds: string[]) {
  let used = 0;
  for (const entry of entries) {
    const room = budget - used - separatorBytes;
    if (room < 24) break;
    const line = clipContextText(entry.label + ' · ' + entry.title + '\n' + entry.content, room, true);
    lines.push(line);
    if (entry.id) selectedIds.push(entry.id);
    // lines.join('\n\n') 只在条目之前产生分隔符；把该分隔符记到实际注入的条目上，
    // 最后一个条目不再被多算 2 字节，账面用量因此与真实注入文本严格一致。
    used += separatorBytes + byteLength(line);
  }
  return used;
}

/** 前后端共用的记忆预算计算：返回实际注入文本与各桶实际注入量/上限。 */
export function buildMemoryBudgetContext(input: MemoryBudgetInput): MemoryBudgetComputation {
  const hasEntries = input.user.length || input.project.length || input.botRules.length || input.botExperience.length;
  if (!hasEntries) {
    return {
      text: '',
      selectedIds: [],
      snapshot: {
        totalBudget: MEMORY_CONTEXT_BUDGET,
        totalUsed: 0,
        headerBytes: 0,
        buckets: { user: { used: 0, cap: MEMORY_BUCKET_BUDGETS.user }, project: { used: 0, cap: MEMORY_BUCKET_BUDGETS.project },
          botRule: { used: 0, cap: MEMORY_BUCKET_BUDGETS.botRule },
          botExperience: { used: 0, cap: MEMORY_CONTEXT_BUDGET - byteLength(MEMORY_HEADER) } },
      },
    };
  }
  const lines = [MEMORY_HEADER];
  const headerBytes = byteLength(MEMORY_HEADER);
  let userUsed = 0;
  let projectUsed = 0;
  const selectedIds: string[] = [];
  if (input.botFirst) {
    userUsed = take(lines, input.user, MEMORY_BUCKET_BUDGETS.user, MEMORY_SEPARATOR_BYTES, selectedIds);
    projectUsed = take(lines, input.project, MEMORY_BUCKET_BUDGETS.project, MEMORY_SEPARATOR_BYTES, selectedIds);
  } else {
    projectUsed = take(lines, input.project, MEMORY_BUCKET_BUDGETS.project, MEMORY_SEPARATOR_BYTES, selectedIds);
    userUsed = take(lines, input.user, MEMORY_BUCKET_BUDGETS.user, MEMORY_SEPARATOR_BYTES, selectedIds);
  }
  const ruleUsed = take(lines, input.botRules, MEMORY_BUCKET_BUDGETS.botRule, MEMORY_SEPARATOR_BYTES, selectedIds);
  const experienceBudget = Math.max(0, MEMORY_CONTEXT_BUDGET - headerBytes - userUsed - projectUsed - ruleUsed);
  const experienceUsed = take(lines, input.botExperience, experienceBudget, MEMORY_SEPARATOR_BYTES, selectedIds);
  const bucket = (used: number, cap: number): MemoryBudgetBucket => ({ used, cap });
  const totalUsed = headerBytes + userUsed + projectUsed + ruleUsed + experienceUsed;
  return {
    text: lines.join('\n\n'),
    selectedIds,
    snapshot: {
      totalBudget: MEMORY_CONTEXT_BUDGET,
      totalUsed,
      headerBytes,
      buckets: {
        user: bucket(userUsed, MEMORY_BUCKET_BUDGETS.user),
        project: bucket(projectUsed, MEMORY_BUCKET_BUDGETS.project),
        botRule: bucket(ruleUsed, MEMORY_BUCKET_BUDGETS.botRule),
        botExperience: bucket(experienceUsed, experienceBudget),
      },
    },
  };
}
