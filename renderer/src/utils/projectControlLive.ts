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
 * 判断一次异步详情响应是否仍然有效：必须对应当前选中实体，且是该实体最新发起的请求。
 * 迟到的旧请求、切换选中项后的旧实体响应一律丢弃。
 */
export function isCurrentLiveResponse(
  incomingId: string,
  selectedId: string | null,
  requestGeneration: number,
  latestGeneration: number,
): boolean {
  return selectedId !== null && incomingId === selectedId && requestGeneration === latestGeneration;
}

/**
 * SSE/刷新只替换任务详情快照：同一修订号保留当前对象，晚到的低修订号不得覆盖高修订号；
 * 验收草稿（resolutions）由调用方按任务实体独立持有，本函数不读取也不清空它。
 */
export function pickLiveTaskDetail(previous: ProjectTask | null, incoming: ProjectTask): ProjectTask | null {
  if (previous && previous.id === incoming.id) {
    if (incoming.revision < previous.revision) return previous;
    if (incoming.revision === previous.revision) return previous;
  }
  return incoming;
}

/** 按实体 ID 保存/更新未提交草稿；刷新其他实体或返回同一引用时保持原对象与其它实体草稿不变。 */
export function updateEntityDraft<T>(
  drafts: Record<string, T>,
  entityId: string,
  update: (current: T | undefined) => T | undefined,
): Record<string, T> {
  const current = drafts[entityId];
  const next = update(current);
  if (next === undefined) {
    if (!(entityId in drafts)) return drafts;
    const copy = { ...drafts };
    delete copy[entityId];
    return copy;
  }
  if (next === current) return drafts;
  return { ...drafts, [entityId]: next };
}
