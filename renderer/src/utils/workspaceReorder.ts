export const WORKSPACE_DRAG_MOVE_THRESHOLD = 6;
export const WORKSPACE_REORDER_ANIMATION_MS = 170;

export type WorkspaceDropEdge = "before" | "after";

export interface WorkspaceDropRect {
  id: string;
  top: number;
  height: number;
}

export interface WorkspaceDropTarget {
  targetId: string;
  edge: WorkspaceDropEdge;
}

export function hasWorkspaceDragMoved(
  startX: number,
  startY: number,
  clientX: number,
  clientY: number,
  threshold = WORKSPACE_DRAG_MOVE_THRESHOLD
): boolean {
  return Math.hypot(clientX - startX, clientY - startY) > threshold;
}

export function workspaceDropTarget(
  rects: readonly WorkspaceDropRect[],
  pointerY: number,
  sourceId: string
): WorkspaceDropTarget | null {
  const candidates = rects.filter((rect) => rect.id !== sourceId && rect.height > 0);
  if (!candidates.length) return null;
  for (const rect of candidates) {
    if (pointerY < rect.top + rect.height / 2) {
      return { targetId: rect.id, edge: "before" };
    }
  }
  const last = candidates[candidates.length - 1];
  return { targetId: last.id, edge: "after" };
}

export function reorderWorkspaceIds(
  ids: readonly string[],
  sourceId: string,
  targetId: string,
  edge: WorkspaceDropEdge
): string[] {
  if (sourceId === targetId || !ids.includes(sourceId) || !ids.includes(targetId)) return [...ids];
  const remaining = ids.filter((id) => id !== sourceId);
  const targetIndex = remaining.indexOf(targetId);
  if (targetIndex < 0) return [...ids];
  const insertAt = targetIndex + (edge === "after" ? 1 : 0);
  return [
    ...remaining.slice(0, insertAt),
    sourceId,
    ...remaining.slice(insertAt),
  ];
}

export function workspaceRollbackOrder<T extends { id: string }>(
  current: readonly T[],
  confirmed: readonly T[]
): T[] {
  const sameMembers = confirmed.length === current.length
    && confirmed.every((workspace) => (
      current.some((item) => item.id === workspace.id)
    ));
  return [...(sameMembers ? confirmed : current)];
}

export function mergeConfirmedWorkspaceOrder<T extends { id: string }>(
  confirmed: readonly T[],
  serverOrder: readonly T[]
): T[] {
  const confirmedById = new Map(confirmed.map((workspace) => [workspace.id, workspace]));
  const serverIds = new Set(serverOrder.map((workspace) => workspace.id));
  const added = confirmed.filter((workspace) => !serverIds.has(workspace.id));
  const reordered = serverOrder.flatMap((workspace) => {
    const latest = confirmedById.get(workspace.id);
    return latest ? [latest] : [];
  });
  return [...added, ...reordered];
}

export function moveWorkspaceByOffset(
  ids: readonly string[],
  workspaceId: string,
  offset: number
): string[] {
  const currentIndex = ids.indexOf(workspaceId);
  if (currentIndex < 0 || offset === 0) return [...ids];
  const nextIndex = Math.max(0, Math.min(ids.length - 1, currentIndex + offset));
  if (nextIndex === currentIndex) return [...ids];
  const next = [...ids];
  next.splice(currentIndex, 1);
  next.splice(nextIndex, 0, workspaceId);
  return next;
}
