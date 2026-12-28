import { useSyncExternalStore } from "react";
import type { SessionStats, SessionThroughputStats } from "../types/contract";

export interface SessionTelemetrySnapshot {
  throughput?: SessionThroughputStats;
  stats?: SessionStats;
  /** 指示快照的用量来自当前轮，而不只是等待态保留的会话累计。 */
  currentTurnStatsAvailable: boolean;
  updatedAt: number;
}

const snapshots = new Map<string, SessionTelemetrySnapshot>();
const lastPublishedAt = new Map<string, number>();
const listeners = new Set<() => void>();
const minimumPublishIntervalMs = 250;

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function sameThroughput(left?: SessionThroughputStats, right?: SessionThroughputStats): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * 统计事件只写入该独立 store。组件按 sessionId 订阅，不会触发 WorkbenchContext
 * 或整页对话列表重渲染；发布节流为 250ms，终态校正可强制立即提交。
 */
export function setSessionTelemetry(
  sessionId: string,
  throughput: SessionThroughputStats | undefined,
  options: { stats?: SessionStats; force?: boolean } = {}
): void {
  if (!sessionId) return;
  const now = Date.now();
  const previous = snapshots.get(sessionId);
  const last = lastPublishedAt.get(sessionId) ?? 0;
  if (!options.force && now - last < minimumPublishIntervalMs) return;
  const next: SessionTelemetrySnapshot = {
    ...(throughput ? { throughput } : {}),
    ...(options.stats ? { stats: options.stats } : previous?.stats ? { stats: previous.stats } : {}),
    currentTurnStatsAvailable: options.stats !== undefined || previous?.currentTurnStatsAvailable === true,
    updatedAt: now
  };
  if (
    sameThroughput(previous?.throughput, next.throughput) &&
    previous?.stats === next.stats &&
    previous?.currentTurnStatsAvailable === next.currentTurnStatsAvailable
  ) return;
  snapshots.set(sessionId, next);
  lastPublishedAt.set(sessionId, now);
  emit();
}

/** 兼容旧本地估算入口；本地估算只覆盖模型速率，不伪造精确 TTFT 或本轮平均。 */
export function setLocalStreamRate(sessionId: string, tokensPerSec: number): void {
  if (!sessionId) return;
  const rate = tokensPerSec > 0 ? tokensPerSec : undefined;
  setSessionTelemetry(
    sessionId,
    rate
      ? {
          phase: "decoding",
          model: {
            tokensPerSec: rate,
            estimated: true,
            source: "mixed",
            phase: "decoding"
          }
        }
      : undefined,
    { force: true }
  );
}

/** 清理指定会话（或全部会话）的实时快照，最终统计随即由 turn_completed 恢复。 */
export function clearLocalStreamRate(sessionId?: string): void {
  if (sessionId === undefined) {
    if (!snapshots.size) return;
    snapshots.clear();
    lastPublishedAt.clear();
    emit();
    return;
  }
  const deleted = snapshots.delete(sessionId);
  lastPublishedAt.delete(sessionId);
  if (deleted) emit();
}

/** 新一轮开始时立即进入等待态，保留已累计的会话统计，并允许首个实时指标立刻发布。 */
export function markSessionTurnWaiting(sessionId: string): void {
  if (!sessionId) return;
  const previous = snapshots.get(sessionId);
  const throughput: SessionThroughputStats = { phase: "waiting" };
  const next: SessionTelemetrySnapshot = {
    throughput,
    ...(previous?.stats ? { stats: previous.stats } : {}),
    currentTurnStatsAvailable: false,
    updatedAt: Date.now()
  };
  lastPublishedAt.delete(sessionId);
  if (sameThroughput(previous?.throughput, next.throughput) && previous?.stats === next.stats &&
    previous?.currentTurnStatsAvailable === next.currentTurnStatsAvailable) return;
  snapshots.set(sessionId, next);
  emit();
}

/** 仅用于测试与诊断，返回当前不可变快照引用。 */
export function getSessionTelemetry(sessionId: string): SessionTelemetrySnapshot | undefined {
  return snapshots.get(sessionId);
}

/** 订阅指定会话的实时统计快照。 */
export function useSessionTelemetry(
  sessionId: string | null | undefined
): SessionTelemetrySnapshot | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (sessionId ? snapshots.get(sessionId) : undefined),
    () => undefined
  );
}

/** 兼容旧的纯速率订阅接口。 */
export function useLocalStreamRate(sessionId: string | null | undefined): number {
  return useSessionTelemetry(sessionId)?.throughput?.model?.tokensPerSec ?? 0;
}
