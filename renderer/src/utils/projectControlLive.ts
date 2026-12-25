import type { BotProfile, BotSchedule, ProjectTask } from "../types/contract";

/** 全局 SSE 触发 Bot / 任务列表局部刷新时的防抖窗口。 */
export const PROJECT_CONTROL_LIVE_DEBOUNCE_MS = 150;

/**
 * 每次 SSE 建连成功都会触发 onOpen。首次建连由页面初始化负责拉取，
 * 后续 onOpen 只可能来自断线重连，必须兜底刷新一次。
 */
export function createLiveOpenHandler(refresh: () => void): () => void {
  let openedOnce = false;
  return () => {
    if (openedOnce) refresh();
    openedOnce = true;
  };
}

export type ProjectTaskPage<T> = {
  items: T[];
  total: number;
  nextBefore?: string;
};

/**
 * 实时刷新已加载多页任务时使用同一筛选条件重走游标：
 * 从最新首页开始补到原有的已加载条数，既保留第 2、3 页，也让已归档或状态变化的任务自然退出。
 */
export async function collectProjectTaskPages<T extends { id: string }>(
  fetchPage: (before?: string) => Promise<ProjectTaskPage<T>>,
  minimumCount: number,
): Promise<ProjectTaskPage<T>> {
  const first = await fetchPage();
  const collected: T[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const append = (page: ProjectTaskPage<T>) => {
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      collected.push(item);
    }
  };
  append(first);
  const target = Math.max(minimumCount, first.items.length);
  let current = first;
  while (collected.length < target && current.nextBefore && !cursors.has(current.nextBefore)) {
    cursors.add(current.nextBefore);
    current = await fetchPage(current.nextBefore);
    append(current);
  }
  return { items: collected, total: current.total, nextBefore: current.nextBefore };
}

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

/** 单桶进度百分比：按该桶自身上限计算，封顶 100%，上限为 0 时返回 0。 */
export function memoryBudgetPercent(used: number, cap: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(cap) || cap <= 0 || used <= 0) return 0;
  return Math.min(100, Math.round(used / cap * 100));
}

/** 修改目标分支或任务类型时，旧增量审查游标可能失效，需要明确询问是否重置。 */
export function scheduleCursorSensitiveChange(
  previous: Pick<BotSchedule, "jobKind" | "targetRef" | "lastSuccessfulCursor">,
  next: { jobKind: string; targetRef: string },
): boolean {
  if (!previous.lastSuccessfulCursor) return false;
  return previous.jobKind !== next.jobKind || (previous.targetRef ?? "").trim() !== next.targetRef.trim();
}

/** 编辑计划时保留原有补跑策略；只有新建计划才使用 latest 默认值。 */
export function scheduleCatchUpPolicy(
  schedule: Pick<BotSchedule, "catchUpPolicy"> | null | undefined,
): BotSchedule["catchUpPolicy"] {
  return schedule?.catchUpPolicy ?? "latest";
}
