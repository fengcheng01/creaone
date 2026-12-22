import type { ChatEntry } from "../types/contract.ts";
import { applyStreamBatches, type StreamDeltaBatch } from "../utils/streamBatch.ts";

type Listener = () => void;

/** 全量快照供缓存、重连和结算读取。纯文本增量只唤醒流式卡片和打开的搜索框。 */
export function createChatFeed(publish: (entries: ChatEntry[]) => void) {
  let current: ChatEntry[] = [];
  const listeners = new Set<Listener>();
  return {
    get current() { return current; },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(next: ChatEntry[] | ((entries: ChatEntry[]) => ChatEntry[])) {
      current = typeof next === "function" ? next(current) : next;
      publish(current);
    },
    append(batches: ReadonlyMap<string, StreamDeltaBatch>) {
      const previous = current;
      current = applyStreamBatches(previous, batches);
      // 丢失 turn_started 时，首个增量仍要挂入消息列表。
      if (current.length !== previous.length || current.some((entry, i) => entry !== previous[i] && !previous[i].isStreaming)) {
        publish(current);
      }
      for (const notify of listeners) notify();
    }
  };
}

export type ChatFeed = ReturnType<typeof createChatFeed>;
