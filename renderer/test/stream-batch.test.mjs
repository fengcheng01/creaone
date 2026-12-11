/**
 * 流式增量攒批的单测：窗口内合并成一次更新；回合结束等事件看到完整内容；条目形状与逐个应用增量时一致。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { applyStreamBatches, createStreamBatcher } from "../src/utils/streamBatch.ts";

/** 手动推进的定时器：timers 里的回调按 run() 触发。 */
function fakeTimers() {
  const timers = new Map();
  let next = 1;
  return {
    timers,
    schedule(callback) {
      const id = next++;
      timers.set(id, callback);
      return id;
    },
    cancel(handle) {
      timers.delete(handle);
    },
    run() {
      const pending = [...timers.values()];
      timers.clear();
      for (const callback of pending) callback();
    },
  };
}

function setup() {
  const clock = fakeTimers();
  const applied = [];
  const batcher = createStreamBatcher({
    intervalMs: 50,
    schedule: clock.schedule,
    cancel: clock.cancel,
    apply: (batches) => applied.push(batches),
  });
  return { clock, applied, batcher };
}

const entry = (turnId, content, extra = {}) => ({
  id: `turn-${turnId}`, role: "assistant", turnId, content, toolCalls: [], approvals: [], isStreaming: true, ...extra
});

test("窗口内的增量合并成一次更新，同一回合的正文与思考分别拼接", () => {
  const { clock, applied, batcher } = setup();

  batcher.push("t1", "text", "你");
  assert.equal(clock.timers.size, 1);
  batcher.push("t1", "text", "好");
  batcher.push("t1", "reasoning", "思");
  batcher.push("t2", "text", "另");
  assert.equal(clock.timers.size, 1, "多次增量只排一个定时器");
  assert.equal(applied.length, 0, "窗口结束前不更新");

  clock.run();
  assert.equal(applied.length, 1);
  assert.deepEqual(Object.fromEntries(applied[0]), { t1: { text: "你好", reasoning: "思" }, t2: { text: "另" } });
  assert.equal(clock.timers.size, 0);
});

test("flush 立即应用并取消定时器；没有增量时不触发更新；之后可以继续攒", () => {
  const { clock, applied, batcher } = setup();

  batcher.flush();
  assert.equal(applied.length, 0);

  batcher.push("t1", "text", "甲");
  batcher.flush();
  assert.equal(applied.length, 1);
  assert.equal(clock.timers.size, 0);
  batcher.flush();
  assert.equal(applied.length, 1, "同一批增量只应用一次");

  batcher.push("t1", "text", "乙");
  clock.run();
  assert.equal(applied.length, 2);
  assert.deepEqual(Object.fromEntries(applied[1]), { t1: { text: "乙" } });
});

test("clear 丢弃增量并取消定时器，peek 只读不消费", () => {
  const { clock, applied, batcher } = setup();
  batcher.push("t1", "text", "甲");

  const view = batcher.peek([entry("t1", "已")]);
  assert.deepEqual(view.map((item) => item.content), ["已甲"]);
  batcher.clear();
  assert.equal(clock.timers.size, 0);
  clock.run();
  assert.equal(applied.length, 0);
  assert.deepEqual(batcher.peek([entry("t1", "已")]).map((item) => item.content), ["已"]);
});

test("已有的助手条目就地追加，其它条目保持原引用，顺序不变", () => {
  const user = { id: "u1", role: "user", content: "问", toolCalls: [], approvals: [] };
  const first = entry("t1", "上");
  const live = entry("t2", "已");
  const untouched = entry("t3", "别");
  const entries = [user, first, live, untouched];

  const next = applyStreamBatches(entries, new Map([["t2", { text: "收", reasoning: "考" }]]));
  assert.equal(next.length, 4);
  assert.equal(next[0], user);
  assert.equal(next[1], first);
  assert.equal(next[3], untouched);
  assert.equal(next[2].content, "已收");
  assert.equal(next[2].reasoning, "考");
  assert.equal(next[2].isStreaming, true);
  // 只追加思考时不带出 reasoning 以外的字段变化。
  assert.deepEqual(applyStreamBatches([live], new Map([["t2", { reasoning: "续" }]]))[0].reasoning, "续");
  assert.equal(applyStreamBatches([live], new Map())[0], live);
});

test("没有对应条目的回合按收到顺序新建，形状与逐个应用增量时一致", () => {
  const next = applyStreamBatches([], new Map([
    ["t1", { text: "答" }],
    ["t2", { reasoning: "想" }],
    ["t3", { text: "答", reasoning: "想" }],
  ]));
  assert.deepEqual(next.map((item) => item.turnId), ["t1", "t2", "t3"]);
  assert.deepEqual(next[0], {
    id: "turn-t1", role: "assistant", turnId: "t1", content: "答", toolCalls: [], subagents: [], approvals: [], isStreaming: true
  });
  assert.equal(next[1].content, "");
  assert.equal(next[1].reasoning, "想");
  assert.equal(next[2].content, "答");
  assert.equal(next[2].reasoning, "想");
});

test("回合结束事件到达前先应用攒下的增量：处理时看到完整内容，条目最终不是流式状态", () => {
  const { clock, applied, batcher } = setup();
  let entries = [];
  let seenAtCompletion = "";
  // 与工作台一致的接线：非增量事件前 flush，增量只入批。
  const onTextDelta = (delta) => batcher.push("t1", "text", delta);
  const onTurnCompleted = () => {
    seenAtCompletion = batcher.peek(entries).find((item) => item.turnId === "t1")?.content ?? "";
    entries = entries.map((item) => (item.turnId === "t1" ? { ...item, isStreaming: false } : item));
  };

  batcher.push("t1", "text", "窗");
  onTextDelta("口");
  onTextDelta("内");
  assert.equal(entries.length, 0, "窗口结束前条目还没更新");

  batcher.flush();
  entries = applyStreamBatches(entries, applied[0]);
  onTurnCompleted();
  clock.run();

  assert.equal(seenAtCompletion, "窗口内");
  assert.equal(entries[0].content, "窗口内");
  assert.equal(entries[0].isStreaming, false, "结束后不再有增量把它改回流式");
});
