import { useSyncExternalStore } from "react";

const rates = new Map<string, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 更新指定会话的本地流式估算速率（tok/s），仅通知速率订阅者，不触发 WorkbenchContext 重渲染。 */
export function setLocalStreamRate(sessionId: string, tokensPerSec: number): void {
  if (!sessionId) return;
  const next = tokensPerSec > 0 ? tokensPerSec : 0;
  if ((rates.get(sessionId) ?? 0) === next) return;
  if (next > 0) rates.set(sessionId, next);
  else rates.delete(sessionId);
  emit();
}

/** 清理指定会话（或全部会话）的本地流式估算速率。 */
export function clearLocalStreamRate(sessionId?: string): void {
  if (sessionId === undefined) {
    if (!rates.size) return;
    rates.clear();
    emit();
    return;
  }
  if (!rates.delete(sessionId)) return;
  emit();
}

/** 订阅指定会话的实时本地流式估算速率（tok/s）。 */
export function useLocalStreamRate(sessionId: string | null | undefined): number {
  return useSyncExternalStore(
    subscribe,
    () => (sessionId ? (rates.get(sessionId) ?? 0) : 0),
    () => 0
  );
}
