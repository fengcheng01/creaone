export const SESSION_GROUP_PREVIEW_LIMIT = 5;

export interface SessionGroupPreview<T> {
  visible: T[];
  canToggle: boolean;
  showAll: boolean;
  overflowCount: number;
  hiddenCount: number;
}

export function previewSessionGroup<T extends { id: string }>(
  sessions: readonly T[],
  options: {
    searching?: boolean;
    expanded?: boolean;
    activeSessionId?: string | null;
    limit?: number;
  } = {}
): SessionGroupPreview<T> {
  const limit = Math.max(1, Math.trunc(options.limit ?? SESSION_GROUP_PREVIEW_LIMIT));
  const total = sessions.length;
  const overflowCount = Math.max(0, total - limit);
  if (options.searching || overflowCount === 0) {
    return {
      visible: [...sessions],
      canToggle: false,
      showAll: true,
      overflowCount,
      hiddenCount: 0,
    };
  }

  const activeIndex = options.activeSessionId
    ? sessions.findIndex((session) => session.id === options.activeSessionId)
    : -1;
  const showAll = options.expanded ?? activeIndex >= limit;
  const visible = showAll
    ? [...sessions]
    : activeIndex >= limit
      ? [...sessions.slice(0, limit - 1), sessions[activeIndex]]
      : sessions.slice(0, limit);
  return {
    visible,
    canToggle: true,
    showAll,
    overflowCount,
    hiddenCount: total - visible.length,
  };
}
