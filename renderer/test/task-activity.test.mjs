import assert from "node:assert/strict";
import test from "node:test";
import { summarizeActivity, taskBudgets } from "../src/utils/taskActivity.ts";

const usage = { elapsedMs: 5000, inputTokens: 10, outputTokens: 15, calls: 2, partialCalls: 0, tokenLimit: 100, timeLimitMs: 0 };

test("任务中心按有记录的会话累计用量，只统计完成任务的耗时中位数", () => {
  const rows = [
    { status: "completed", usage },
    { status: "completed" },
    { status: "completed", usage: { ...usage, elapsedMs: 1000 } },
    { status: "running", usage: { ...usage, partialCalls: 1 } },
    { status: "failed", usage }
  ];
  assert.deepEqual(summarizeActivity(rows), { measured: 4, calls: 8, tokens: 100, partial: true, median: 3000, completed: 2 });
  assert.equal(summarizeActivity(rows.slice(3)).median, null);
  assert.equal(summarizeActivity(rows.slice(0, 1)).median, 5000);
  assert.equal(summarizeActivity([]).measured, 0);
});

test("仅展示正在执行或等待确认任务的实际预算占用，保留超额值", () => {
  assert.deepEqual(taskBudgets({ status: "completed", usage }), []);
  assert.deepEqual(taskBudgets({ status: "running" }), []);
  assert.deepEqual(taskBudgets({ status: "running", usage }), [{ name: "Token 预算", used: 25, limit: 100, percent: 25 }]);
  assert.equal(taskBudgets({ status: "pending", usage: { ...usage, timeLimitMs: 4000 } })[0].percent, 125);
});
