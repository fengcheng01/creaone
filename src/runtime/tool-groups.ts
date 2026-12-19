import { toolGroupIds } from '../shared/contract.ts';
import type { Plugin, ToolGroupId } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

const groupIds: readonly string[] = toolGroupIds;

/**
 * 解析本次任务按需加载的工具组：必须是可按需加载、已安装且没有加载错误的插件
 * （用户全局关闭的插件状态是 disabled，仍然可以按需加载）。
 * 全局已启用的插件本来就会加载，不重复计入；其余情况直接拒绝，不静默忽略。
 */
export function resolveToolGroups(plugins: readonly Pick<Plugin, 'id' | 'enabled' | 'status'>[],
  requested: readonly string[] = []): Set<ToolGroupId> {
  const enabled = new Set(plugins.filter(plugin => plugin.enabled && plugin.status === 'ready').map(plugin => plugin.id));
  const groups = new Set<ToolGroupId>();
  for (const id of new Set(requested)) {
    if (!groupIds.includes(id)) throw new ApiError(40001, `「${id}」不是可按需加载的工具组`);
    const plugin = plugins.find(item => item.id === id);
    if (!plugin || plugin.status === 'error') {
      throw new ApiError(40001, `工具组「${id}」未安装或不可用，无法按需加载`);
    }
    if (!enabled.has(id)) groups.add(id as ToolGroupId);
  }
  return groups;
}
