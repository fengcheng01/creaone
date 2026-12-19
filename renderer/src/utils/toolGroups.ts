/**
 * 按需加载工具组的纯逻辑：可选工具组、勾选与提交载荷
 * 无 DOM / React 依赖，供输入框选择器与 Node 单元测试共用
 */

import type { ExtensionPlugin, ToolGroupId } from "../types/contract.ts";

/** 键与运行时契约里的工具组一一对应：少写或写错会在类型检查时暴露。 */
export const toolGroupLabels: Record<ToolGroupId, string> = {
  "work-browser": "工作浏览器",
  "office-suite": "办公套件",
  "review-triage-kit": "审查清单"
};

/** 可按需加载的工具组：已安装且没有加载错误；全局已启用的标注出来，不必重复勾选。 */
export function onDemandToolGroupOptions(
  plugins: readonly Pick<ExtensionPlugin, "id" | "enabled" | "status">[]
): Array<{ id: ToolGroupId; label: string; enabled: boolean }> {
  return (Object.keys(toolGroupLabels) as ToolGroupId[]).flatMap((id) => {
    const plugin = plugins.find((item) => item.id === id);
    if (!plugin || plugin.status === "error") return [];
    return [{ id, label: toolGroupLabels[id], enabled: plugin.enabled === true && plugin.status === "ready" }];
  });
}

/** 勾选或取消一个工具组；全局已启用的不在待加载清单里。 */
export function toggleToolGroup(
  selected: readonly ToolGroupId[],
  id: ToolGroupId,
  options: ReadonlyArray<{ id: ToolGroupId; enabled: boolean }> = []
): ToolGroupId[] {
  if (options.find((option) => option.id === id)?.enabled) return [...selected];
  return selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
}

/** 发送时只带确实勾选的工具组；没有勾选时不带这个字段。 */
export function requestedToolGroups(
  selected: readonly ToolGroupId[],
  options: ReadonlyArray<{ id: ToolGroupId; enabled: boolean }> = []
): ToolGroupId[] | undefined {
  const ids = selected.filter((id) => options.find((option) => option.id === id && !option.enabled));
  return ids.length ? ids : undefined;
}
