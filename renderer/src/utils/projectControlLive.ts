import type { BotProfile, ProjectTask } from "../types/contract";

/** 全局 SSE 触发 Bot / 任务列表局部刷新时的防抖窗口。 */
export const PROJECT_CONTROL_LIVE_DEBOUNCE_MS = 150;

/** 列表刷新后确定 Bot 选中项：优先保留仍存在的旧选中，归档项被移除时回退到首项或空。 */
export function resolveBotSelection(
  previousId: string | null,
  bots: BotProfile[],
  focusedId?: string | null,
): string | null {
  const wanted = focusedId ?? previousId;
  if (wanted && bots.some(bot => bot.id === wanted)) return wanted;
  if (previousId && bots.some(bot => bot.id === previousId)) return previousId;
  return bots[0]?.id ?? null;
}

/** 列表刷新后确定任务卡选中项：归档/过滤掉当前项时清空或回退首项，分页追加时保留原选中。 */
export function resolveTaskSelection(
  previousId: string | null,
  ids: string[],
  options: { append?: boolean; focusedId?: string | null } = {},
): string | null {
  const wanted = options.focusedId ?? previousId;
  if (wanted && ids.includes(wanted)) return wanted;
  if (options.append && previousId) return previousId;
  if (previousId && ids.includes(previousId)) return previousId;
  return ids[0] ?? null;
}

/**
 * SSE 局部刷新只替换任务详情快照：同一修订号保留当前对象，不重建正在查看/编辑的视图；
 * 验收草稿（resolutions）由调用方独立状态持有，本函数不读取也不清空它。
 */
export function pickLiveTaskDetail(previous: ProjectTask | null, incoming: ProjectTask): ProjectTask | null {
  if (previous && previous.id === incoming.id && previous.revision === incoming.revision) return previous;
  return incoming;
}
