import type { ChatEntry } from "../types/contract";

/** 只携带增量、不会收尾回合的事件：它们之间不需要先应用攒下的增量 */
export const INCREMENTAL_STREAM_EVENTS: ReadonlySet<string> = new Set(["text_delta", "reasoning_delta"]);

/** 一个回合在一个合并窗口内收到的增量 */
export interface StreamDeltaBatch {
  text?: string;
  reasoning?: string;
}

export interface StreamBatcherOptions {
  /** 合并窗口（毫秒）：窗口内的增量只触发一次状态更新 */
  intervalMs: number;
  schedule: (callback: () => void) => unknown;
  cancel: (handle: unknown) => void;
  /** 把一个窗口内攒下的增量应用到状态上 */
  apply: (batches: Map<string, StreamDeltaBatch>) => void;
}

export interface StreamBatcher {
  push(turnId: string, kind: keyof StreamDeltaBatch, delta: string): void;
  /** 立即应用尚未应用的增量 */
  flush: () => void;
  /** 丢弃尚未应用的增量 */
  clear: () => void;
  /** 把尚未应用的增量叠加到给定条目上（只读视图，不改变状态） */
  peek: (entries: ChatEntry[]) => ChatEntry[];
}

/**
 * 把流式增量攒起来，按固定间隔合并成一次状态更新。
 * 模型输出快时每个增量都会触发一次全局重渲染，这里把渲染频率限制在每窗口一次。
 */
export function createStreamBatcher(options: StreamBatcherOptions): StreamBatcher {
  let pending = new Map<string, StreamDeltaBatch>();
  let timer: unknown = null;
  const flush = () => {
    if (timer !== null) {
      options.cancel(timer);
      timer = null;
    }
    const batches = pending;
    pending = new Map();
    if (batches.size > 0) options.apply(batches);
  };
  return {
    push(turnId, kind, delta) {
      const batch = pending.get(turnId) ?? {};
      batch[kind] = (batch[kind] ?? "") + delta;
      pending.set(turnId, batch);
      if (timer === null) timer = options.schedule(flush);
    },
    flush,
    clear() {
      if (timer !== null) {
        options.cancel(timer);
        timer = null;
      }
      pending = new Map();
    },
    peek: (entries) => applyStreamBatches(entries, pending),
  };
}

/** 把一批增量应用到对话条目上：已有条目就地追加，没有的按现有形状新建。已有条目的顺序不变。 */
export function applyStreamBatches(entries: ChatEntry[], batches: ReadonlyMap<string, StreamDeltaBatch>): ChatEntry[] {
  if (batches.size === 0) return entries;
  const matched = new Set<string>();
  const next = entries.map((entry) => {
    if (entry.role !== "assistant" || !entry.turnId) return entry;
    const batch = batches.get(entry.turnId);
    if (!batch) return entry;
    matched.add(entry.turnId);
    return {
      ...entry,
      ...(batch.text ? { content: entry.content + batch.text } : {}),
      ...(batch.reasoning ? { reasoning: (entry.reasoning ?? "") + batch.reasoning } : {}),
      isStreaming: true
    };
  });
  const created: ChatEntry[] = [];
  for (const [turnId, batch] of batches) {
    if (matched.has(turnId)) continue;
    created.push({
      id: `turn-${turnId}`,
      role: "assistant",
      turnId,
      content: batch.text ?? "",
      ...(batch.reasoning !== undefined ? { reasoning: batch.reasoning } : {}),
      toolCalls: [],
      subagents: [],
      approvals: [],
      isStreaming: true
    });
  }
  return created.length > 0 ? [...next, ...created] : next;
}
