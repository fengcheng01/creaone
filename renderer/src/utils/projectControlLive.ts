import type { ProjectTask } from "../types/contract";

/** 全局 SSE 触发任务列表局部刷新时的防抖窗口。 */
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

export type TaskDetailSlot = {
  status: "loading" | "ready" | "error";
  task: ProjectTask | null;
  error?: string;
};

/** 仅当当前选中 ID 与已就绪详情 ID 严格一致时，才开放写操作按钮。 */
export function isTaskDetailActionable(
  selectedId: string | null,
  slot: TaskDetailSlot | undefined,
): slot is { status: "ready"; task: ProjectTask } {
  return Boolean(
    selectedId !== null
    && slot
    && slot.status === "ready"
    && slot.task
    && slot.task.id === selectedId,
  );
}

/**
 * 实时刷新已加载多页任务时使用同一筛选条件重走游标：
 * - 总数固定沿用首屏返回的 total，避免后续页或游标影响导致缩水；
 * - 若游标重复或某页没有新增唯一项，立即终止并清除 nextBefore，防止死循环。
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
    let added = 0;
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      collected.push(item);
      added += 1;
    }
    return added;
  };
  append(first);
  const target = Math.max(minimumCount, first.items.length);
  let current = first;
  let nextBefore = first.nextBefore;
  while (collected.length < target && nextBefore && !cursors.has(nextBefore)) {
    cursors.add(nextBefore);
    current = await fetchPage(nextBefore);
    const added = append(current);
    if (added === 0) {
      nextBefore = undefined;
      break;
    }
    nextBefore = current.nextBefore && !cursors.has(current.nextBefore) ? current.nextBefore : undefined;
  }
  return { items: collected, total: first.total, nextBefore };
}

/** 列表刷新后确定任务卡选中项：归档/过滤掉当前项时清空或回退首项，分页追加时保留原选中；显式聚焦目标时绝不回退到首屏第一项。 */
export function resolveTaskSelection(
  previousId: string | null,
  ids: string[],
  options: { append?: boolean; focusedId?: string | null } = {},
): string | null {
  const focused = typeof options.focusedId === "string" && options.focusedId.trim()
    ? options.focusedId
    : null;
  if (focused) return focused;
  if (options.append && previousId) return previousId;
  if (previousId && ids.includes(previousId)) return previousId;
  return ids[0] ?? null;
}

/** 待提交验收草稿：绑定写入时的条件正文，防止条件改写或删除后把旧证据提交给新条件。 */
export type CriterionResolutionEntry = {
  status: "verified" | "waived";
  evidence: string;
  reason: string;
  operator: string;
  criterionText: string;
};

/** 校准任务验收草稿：仅保留仍存在、仍未验证且正文未改变的条目。 */
export function reconcileCriterionResolutions(
  criteria: readonly Pick<ProjectTask["acceptanceCriteria"][number], "id" | "text" | "status">[],
  draft: Readonly<Record<string, CriterionResolutionEntry>> | undefined,
): { next: Record<string, CriterionResolutionEntry>; invalidatedIds: string[] } {
  if (!draft) return { next: {}, invalidatedIds: [] };
  const byId = new Map(criteria.map(item => [item.id, item] as const));
  const next: Record<string, CriterionResolutionEntry> = {};
  const invalidatedIds: string[] = [];
  for (const [id, entry] of Object.entries(draft)) {
    const criterion = byId.get(id);
    if (!criterion || criterion.status !== "unverified" || criterion.text !== entry.criterionText) {
      invalidatedIds.push(id);
      continue;
    }
    next[id] = entry;
  }
  return {
    next: invalidatedIds.length === 0 ? (draft as Record<string, CriterionResolutionEntry>) : next,
    invalidatedIds,
  };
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
