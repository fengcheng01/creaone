import type { Store } from '../storage/db.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import { PersonalAssistantRepository } from '../storage/personal-assistant-repository.ts';
import type { MemoryBudgetSnapshot } from '../shared/project-control.ts';
import {
  buildMemoryBudgetContext,
  type MemoryBudgetEntry,
  type MemoryBudgetInput,
} from '../../common/memory-budget.ts';
import { clipContextText } from './context-text.ts';

/**
 * 构建 V2.1 全局唯一长期个人助手身份与权限边界提示（上限 2KB）。
 * 优先级高于底层执行引擎默认自我介绍，但不放宽运行时权限上限。
 */
export function buildAssistantIdentityContext(
  store: Store,
  explicitWorkspaceId?: string | null,
): string {
  const repo = new PersonalAssistantRepository(store);
  const profile = repo.getProfile();
  const capLabel = profile.permissionCap === 'read_only' ? '只读保护' : '标准审批';
  const capDesc = profile.permissionCap === 'read_only'
    ? '只读保护（仅可在授权范围内分析与阅读，禁止修改文件、提交代码、运行破坏性命令）'
    : '标准审批（受授权项目边界与高风险审批门禁约束，不宣称未授权能力）';
  const authorizedNames = profile.authorizedWorkspaceIds
    .map(wsId => store.get<{ name: string }>('SELECT name FROM workspaces WHERE id=?', wsId)?.name)
    .filter((name): name is string => Boolean(name));
  const boundWsName = explicitWorkspaceId && repo.isWorkspaceAuthorized(explicitWorkspaceId, profile)
    ? store.get<{ name: string }>('SELECT name FROM workspaces WHERE id=?', explicitWorkspaceId)?.name
    : undefined;
  const lines = [
    `当前个人助手身份：${profile.name}（CreaOne 全局唯一长期个人助手，权限上限：${capLabel}）`,
    authorizedNames.length
      ? `已授权项目：${authorizedNames.join('、')}`
      : '已授权项目：暂无（需用户显式授权后才可访问项目记忆或执行项目任务）',
    boundWsName ? `当前话题显式绑定项目：${boundWsName}` : '当前话题绑定项目：未绑定（多授权项目时不得盲猜目标项目）',
    `生效权限边界：${capDesc}`,
    `沟通风格与偏好：${profile.stylePrompt}`,
    `回答原则：必须以「${profile.name}」的身份作答，不要把底层执行引擎（如 Codex、Claude Code）当作你的产品身份。切换底座引擎后，身份、记忆与授权边界保持不变。`,
  ].join('\n');
  return clipContextText(lines, 2_048, true);
}

/**
 * 构建 V2.1 个人助手记忆上下文（单一权威表 assistant_memories，绝不混拼旧 memories 表）。
 * 仅读取 scope='personal' 与显式已授权 workspaceId 的记忆，并走统一预算裁剪。
 */
export function buildAssistantMemoryContext(
  store: Store,
  options: { workspaceId?: string | null; query?: string; limit?: number } = {},
): string {
  const repo = new PersonalAssistantRepository(store);
  const items = repo.searchMemoriesForContext({
    workspaceId: options.workspaceId ?? null,
    query: options.query,
    limit: options.limit ?? 30,
  });
  if (!items.length) return '';
  const ruleEntries: MemoryBudgetEntry[] = [];
  const expEntries: MemoryBudgetEntry[] = [];
  for (const item of items) {
    const scopeLabel = item.scope === 'personal' ? '个人' : '已授权项目';
    const entry: MemoryBudgetEntry = {
      id: item.id,
      label: item.kind === 'rule' ? `${scopeLabel}规则` : item.kind === 'fact' ? `${scopeLabel}事实` : `${scopeLabel}经验`,
      title: item.title,
      content: item.content,
    };
    if (item.kind === 'rule') ruleEntries.push(entry);
    else expEntries.push(entry);
  }
  const result = buildMemoryBudgetContext({
    user: [],
    project: [],
    botRules: ruleEntries,
    botExperience: expEntries,
    botFirst: true,
  });
  if (result.selectedIds.length > 0) {
    repo.touchMemoryUsage(result.selectedIds);
  }
  return result.text;
}

function collectMemoryBudgetInput(
  store: Pick<Store, 'memories'>,
  workspaceId: string,
): MemoryBudgetInput {
  const memories = store.memories(workspaceId);
  const active = memories.filter(memory => memory.enabled);
  const make = (scope: 'user' | 'project'): MemoryBudgetEntry[] => active
    .filter(memory => memory.scope === scope)
    .map(memory => ({
      label: scope === 'project' ? '工作空间' : '个人', title: memory.title, content: memory.content,
    }));
  return {
    user: make('user'),
    project: make('project'),
    botRules: [],
    botExperience: [],
    botFirst: false,
  };
}

/** 普通项目会话记忆上下文（仅读取旧工作空间 memories 表；个人助手话题请走 buildAssistantMemoryContext）。 */
export function buildMemoryContext(
  store: Pick<Store, 'memories'> & Partial<Pick<Store, 'run'>>,
  workspaceId: string,
  _unused?: string,
  _writer?: Pick<DatabaseWriter, 'enqueue'>,
): string {
  const input = collectMemoryBudgetInput(store, workspaceId);
  if (!input.user.length && !input.project.length) return '';
  return buildMemoryBudgetContext(input).text;
}

/** 返回与 buildMemoryContext 同口径的预算快照。 */
export function buildMemoryBudgetSnapshot(
  store: Pick<Store, 'memories'>,
  workspaceId: string,
): MemoryBudgetSnapshot {
  return buildMemoryBudgetContext(collectMemoryBudgetInput(store, workspaceId)).snapshot;
}
