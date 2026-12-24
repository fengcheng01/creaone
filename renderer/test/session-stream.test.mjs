import assert from "node:assert/strict";
import test from "node:test";
import { apiClient } from "../src/api/client.ts";
import { preserveStreamingTurns } from "../src/utils/harness.ts";
import { applyStreamBatches, createStreamBatcher } from "../src/utils/streamBatch.ts";

const flush = () => new Promise(resolve => setImmediate(resolve));

function installStreamFetch(t) {
  const connections = [];
  const encoder = new TextEncoder();
  t.mock.method(globalThis, "fetch", async (input, init) => {
    let controller;
    const body = new ReadableStream({
      start(value) { controller = value; }
    });
    const connection = {
      url: new URL(String(input)),
      headers: new Headers(init.headers),
      push(event, id, payload) {
        controller.enqueue(encoder.encode(
          `event: ${event}\n${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(payload)}\n\n`
        ));
      },
      close() { controller.close(); }
    };
    connections.push(connection);
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  return connections;
}

test("会话流用请求头鉴权和最后收到的 ID 重连，忽略重复帧并在缓冲缺口重置游标", async (t) => {
  let reconnect;
  const connections = installStreamFetch(t);
  t.mock.method(globalThis, "setTimeout", (callback) => { reconnect = callback; return 1; });
  t.mock.method(globalThis, "clearTimeout", () => {});
  globalThis.window = globalThis;
  let unsubscribe;
  t.after(() => {
    unsubscribe?.();
    delete globalThis.window;
    apiClient.setConfig({ baseUrl: "", token: "" });
  });

  apiClient.setConfig({ baseUrl: "http://localhost:47123", token: "a+b" });
  const deltas = [];
  unsubscribe = apiClient.subscribeSessionStream("session", { onTextDelta: (p) => deltas.push(p.delta) });
  await flush();
  const [first] = connections;
  assert.equal(first.url.searchParams.get("token"), null);
  assert.equal(first.url.searchParams.get("view"), "compact");
  assert.equal(first.url.searchParams.get("after"), null);
  assert.equal(first.headers.get("Authorization"), "Bearer a+b");
  first.push("heartbeat", "0", { ts: 1 });
  first.push("text_delta", "2", { delta: "甲" });
  first.push("turn_metrics", "3", {});
  first.close();
  await flush();
  await flush();
  reconnect();
  await flush();

  const second = connections[1];
  assert.equal(second.url.searchParams.get("token"), null);
  assert.equal(second.url.searchParams.get("after"), "3");
  assert.equal(second.headers.get("Authorization"), "Bearer a+b");
  assert.equal(second.headers.get("Last-Event-ID"), "3");
  second.push("text_delta", "2", { delta: "重复" });
  second.push("text_delta", "4", { delta: "乙" });
  second.push("heartbeat", "", { ts: 2, replayGap: true });
  second.push("text_delta", "1", { delta: "丙" });
  await flush();
  assert.deepEqual(deltas, ["甲", "乙", "丙"]);
});

test("全局流分发 project_control_updated，断线重连后重新 onOpen 以兜底刷新列表", async (t) => {
  let reconnect;
  const connections = installStreamFetch(t);
  const originalSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    if (delay >= 1000) { reconnect = callback; return 1; }
    return originalSetTimeout(callback, delay);
  });
  t.mock.method(globalThis, "clearTimeout", () => {});
  globalThis.window = globalThis;
  let unsubscribe;
  t.after(() => {
    unsubscribe?.();
    delete globalThis.window;
    apiClient.setConfig({ baseUrl: "", token: "" });
  });

  apiClient.setConfig({ baseUrl: "http://localhost:47123", token: "t" });
  const updates = [];
  const lifecycle = [];
  unsubscribe = apiClient.subscribeSessionStream(null, {
    onOpen: () => lifecycle.push("open"),
    onReconnect: () => lifecycle.push("reconnect"),
    onProjectControlUpdated: (payload) => updates.push(payload),
  });
  await flush();
  assert.equal(connections.length, 1);
  assert.deepEqual(lifecycle, ["open"]);
  connections[0].push("project_control_updated", "1", { resource: "bot", action: "created", id: "bot-1" });
  await flush();
  assert.deepEqual(updates, [{ resource: "bot", action: "created", id: "bot-1" }]);

  connections[0].close();
  await flush();
  await flush();
  assert.deepEqual(lifecycle, ["open", "reconnect"]);
  reconnect();
  await flush();
  assert.equal(connections.length, 2);
  assert.deepEqual(lifecycle, ["open", "reconnect", "open"], "每次重连成功都要重新触发 onOpen 兜底刷新");
  connections[1].push("project_control_updated", "2", { resource: "run", action: "status_changed", id: "run-1" });
  await flush();
  assert.equal(updates.at(-1).id, "run-1");
});

test("历史补拉保留进行中的增量，结束后以已保存的输出为准", () => {
  const live = { role: "assistant", turnId: "t", isStreaming: true, content: "已接收", reasoning: "思考" };
  const placeholder = { role: "assistant", turnId: "t", isStreaming: true, content: "" };
  const finished = { role: "assistant", turnId: "t", isStreaming: false, content: "完整回复" };
  assert.deepEqual(preserveStreamingTurns([live], [placeholder]), [live]);
  assert.deepEqual(preserveStreamingTurns([live], [finished]), [finished]);
});

test("历史补拉尚未包含首轮占位时补回流式消息，且不会与已结束回复重复", () => {
  const live = { role: "assistant", turnId: "live", isStreaming: true, content: "首字" };
  const earlier = { id: "turn-earlier", role: "assistant", turnId: "earlier", content: "旧回复" };
  assert.deepEqual(
    preserveStreamingTurns([earlier, live], [earlier]).map(entry => entry.turnId),
    ["earlier", "live"]
  );
  assert.deepEqual(
    preserveStreamingTurns([live], [{
      role: "assistant",
      turnId: "live",
      isStreaming: false,
      content: "权威完整回复"
    }]).map(entry => [entry.turnId, entry.isStreaming]),
    [["live", false]]
  );
});

test("离开会话很久后遗留的旧流式缓存不会追加到更新的权威历史末尾", () => {
  const stale = {
    role: "assistant",
    turnId: "old-live",
    isStreaming: true,
    content: "旧缓存",
    createdAt: "2026-12-18T00:00:00.000Z"
  };
  const newer = {
    role: "assistant",
    turnId: "new-finished",
    isStreaming: false,
    content: "新回复",
    createdAt: "2026-12-19T00:00:00.000Z"
  };
  assert.deepEqual(preserveStreamingTurns([stale], [newer]), [newer]);
});

test("非增量事件派发前先通知订阅方应用攒下的增量，增量事件之间不打断攒批", async (t) => {
  const connections = installStreamFetch(t);
  globalThis.window = globalThis;
  t.after(() => {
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

  await flush();
  const [source] = connections;
  source.push("text_delta", "1", { turnId: "t", delta: "甲" });
  source.push("reasoning_delta", "2", { turnId: "t", delta: "思" });
  await flush();
  assert.deepEqual(before, [], "增量事件不触发提前应用");
  assert.equal(content, "");

  source.push("tool_call", "3", { callId: "c1" });
  await flush();
  assert.deepEqual(before, ["tool_call"]);
  assert.equal(content, "甲");
  source.push("turn_completed", "4", {});
  source.push("heartbeat", "5", { ts: 1 });
  await flush();
  assert.deepEqual(before, ["tool_call", "turn_completed", "heartbeat"]);
  assert.equal(seenAtCompletion, "甲");
});
