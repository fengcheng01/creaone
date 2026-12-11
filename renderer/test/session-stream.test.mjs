import assert from "node:assert/strict";
import test from "node:test";
import { apiClient } from "../src/api/client.ts";
import { preserveStreamingTurns } from "../src/utils/harness.ts";
import { applyStreamBatches, createStreamBatcher } from "../src/utils/streamBatch.ts";

test("会话流用最后收到的 ID 重连，忽略重复帧并在缓冲缺口重置游标", (t) => {
  const sources = [];
  let reconnect;
  class Source extends EventTarget {
    constructor(url) {
      super();
      this.url = new URL(url);
      sources.push(this);
    }
    close() {}
    send(type, lastEventId, payload) {
      this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload), lastEventId }));
    }
  }
  t.mock.method(globalThis, "setTimeout", (callback) => { reconnect = callback; return 1; });
  t.mock.method(globalThis, "clearTimeout", () => {});
  const originalEventSource = globalThis.EventSource;
  let unsubscribe;
  globalThis.EventSource = Source;
  globalThis.window = globalThis;
  t.after(() => {
    unsubscribe?.();
    globalThis.EventSource = originalEventSource;
    delete globalThis.window;
    apiClient.setConfig({ baseUrl: "", token: "" });
  });

  apiClient.setConfig({ baseUrl: "http://localhost:47123", token: "a+b" });
  const deltas = [];
  unsubscribe = apiClient.subscribeSessionStream("session", { onTextDelta: (p) => deltas.push(p.delta) });
  const [first] = sources;
  assert.equal(first.url.searchParams.get("after"), null);
  first.send("heartbeat", "0", { ts: 1 });
  first.send("text_delta", "2", { delta: "甲" });
  first.send("turn_metrics", "3", {});
  first.onerror();
  reconnect();

  const second = sources[1];
  assert.equal(second.url.searchParams.get("token"), "a+b");
  assert.equal(second.url.searchParams.get("after"), "3");
  first.send("text_delta", "4", { delta: "旧连接" });
  second.send("text_delta", "2", { delta: "重复" });
  second.send("text_delta", "4", { delta: "乙" });
  second.send("heartbeat", "", { ts: 2, replayGap: true });
  second.send("text_delta", "1", { delta: "丙" });
  assert.deepEqual(deltas, ["甲", "乙", "丙"]);
});

test("历史补拉保留进行中的增量，结束后以已保存的输出为准", () => {
  const live = { role: "assistant", turnId: "t", isStreaming: true, content: "已接收", reasoning: "思考" };
  const placeholder = { role: "assistant", turnId: "t", isStreaming: true, content: "" };
  const finished = { role: "assistant", turnId: "t", isStreaming: false, content: "完整回复" };
  assert.deepEqual(preserveStreamingTurns([live], [placeholder]), [live]);
  assert.deepEqual(preserveStreamingTurns([live], [finished]), [finished]);
});

test("非增量事件派发前先通知订阅方应用攒下的增量，增量事件之间不打断攒批", (t) => {
  const sources = [];
  class Source extends EventTarget {
    constructor() {
      super();
      sources.push(this);
    }
    close() {}
    send(type, payload) {
      this.seq = (this.seq ?? 0) + 1;
      this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload), lastEventId: String(this.seq) }));
    }
  }
  const originalEventSource = globalThis.EventSource;
  globalThis.EventSource = Source;
  globalThis.window = globalThis;
  t.after(() => {
    globalThis.EventSource = originalEventSource;
    delete globalThis.window;
    apiClient.setConfig({ baseUrl: "", token: "" });
  });
  t.mock.method(globalThis, "setTimeout", () => 1);
  t.mock.method(globalThis, "clearTimeout", () => {});

  apiClient.setConfig({ baseUrl: "http://localhost:47123", token: "" });
  const before = [];
  let content = "";
  let seenAtCompletion = "";
  const batcher = createStreamBatcher({
    intervalMs: 50,
    schedule: () => 1,
    cancel: () => {},
    apply: (batches) => { content = applyStreamBatches([{ id: "turn-t", role: "assistant", turnId: "t", content, toolCalls: [], approvals: [] }], batches)[0].content; },
  });
  const unsubscribe = apiClient.subscribeSessionStream("session", {
    beforeEvent: (name) => { before.push(name); batcher.flush(); },
    onTextDelta: (p) => batcher.push(p.turnId, "text", p.delta),
    onReasoningDelta: (p) => batcher.push(p.turnId, "reasoning", p.delta),
    onToolCall: () => {},
    onTurnCompleted: () => { seenAtCompletion = content; },
  });
  t.after(unsubscribe);

  const [source] = sources;
  source.send("text_delta", { turnId: "t", delta: "甲" });
  source.send("reasoning_delta", { turnId: "t", delta: "思" });
  assert.deepEqual(before, [], "增量事件不触发提前应用");
  assert.equal(content, "");

  source.send("tool_call", { callId: "c1" });
  assert.deepEqual(before, ["tool_call"]);
  assert.equal(content, "甲");
  source.send("turn_completed", {});
  source.send("heartbeat", { ts: 1 });
  assert.deepEqual(before, ["tool_call", "turn_completed", "heartbeat"]);
  assert.equal(seenAtCompletion, "甲");
});
