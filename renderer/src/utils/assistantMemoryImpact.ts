type ImpactMemory = {
  scope: string;
  sourceTopicId: string | null;
};

type ImpactTopic = {
  sessionId: string;
  workspaceId?: string | null;
};

/**
 * 列出删除记忆时会受影响的当前话题。个人记忆进入个人范围话题，项目记忆只进入
 * 绑定该项目的会话；来源话题始终列出，避免把来源脱钩后漏报。
 */
export function topicsAffectedByMemory<T extends ImpactTopic>(
  memory: ImpactMemory,
  topics: readonly T[],
): T[] {
  const seen = new Set<string>();
  return topics.filter(topic => {
    const affected = memory.scope === "personal" ||
      topic.workspaceId === memory.scope ||
      topic.sessionId === memory.sourceTopicId;
    if (!affected || seen.has(topic.sessionId)) return false;
    seen.add(topic.sessionId);
    return true;
  });
}
