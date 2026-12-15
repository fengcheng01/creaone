import assert from "node:assert/strict";
import test from "node:test";
import {
  isTaskHistoryRange, summarizeTaskHistory, taskHistoryRangeMs, taskHistoryTrend
} from "../../common/task-history.ts";
import {
  TASK_ACTIVITY_FALLBACK_POLL_MS,
  TASK_ACTIVITY_POLL_MS,
  queueActionMeta,
  queueActivityPatch,
  queueActivitySummary,
  summarizeActivity,
  taskActivityPollInterval,
  taskBudgets
} from "../src/utils/taskActivity.ts";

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

test("任务历史汇总排除取消样本的成功率并只统计已完成耗时", () => {
  const row = (status, elapsedMs, partialCalls = 0) => ({
    status, updatedAt: "2026-12-15T10:00:00.000Z",
    usage: { ...usage, elapsedMs, partialCalls }
  });
  const summary = summarizeTaskHistory([
    row("completed", 5000),
    row("completed", 1000, 1),
    row("failed", 7000),
    row("interrupted", 3000),
    row("cancelled", 9000),
    { status: "completed", updatedAt: "2026-12-15T10:00:00.000Z" }
  ]);
  assert.deepEqual(summary, {
    total: 6, completed: 3, failed: 1, interrupted: 1, cancelled: 1,
    successRate: 60, measured: 5, calls: 10, tokens: 125,
    partial: true, medianMs: 3000
  });
  assert.equal(summarizeTaskHistory([]).successRate, null);
  assert.equal(summarizeTaskHistory([row("cancelled", 1)]).successRate, null);
});

test("任务历史趋势按范围分桶，范围外样本不会进入图表", () => {
  const hour = 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 15, 12);
  const record = (status, hoursAgo, elapsedMs = 0, tokens = 0) => ({
    status,
    updatedAt: new Date(now - hoursAgo * hour).toISOString(),
    usage: {
      elapsedMs, calls: 1, inputTokens: tokens, outputTokens: 0,
      partialCalls: 0, tokenLimit: 0, timeLimitMs: 0
    }
  });
  const rows = [
    record("completed", 10, 5000, 20),
    record("completed", 2, 1000, 30),
    record("failed", 3, 2000, 40),
    record("cancelled", 5, 3000),
    record("completed", 48, 9000, 50),
    record("completed", 200, 500, 10)
  ];
  const day = taskHistoryTrend(rows, "24h", now);
  assert.equal(day.length, 6);
  assert.deepEqual(day.map(point => point.taskCount), [0, 0, 0, 1, 1, 2]);
  assert.equal(day[3].successRate, 100);
  assert.equal(day[3].medianMs, 5000);
  assert.equal(day[4].successRate, null);
  assert.equal(day[4].cancelled, 1);
  assert.equal(day[5].successRate, 50);
  assert.equal(day[5].medianMs, 1000);
  assert.equal(day[5].cancelled, 0);
  assert.equal(taskHistoryTrend(rows, "7d", now).reduce((sum, point) => sum + point.taskCount, 0), 5);
  assert.equal(taskHistoryTrend(rows, "7d", now).length, 7);
  assert.equal(taskHistoryTrend(rows, "30d", now).reduce((sum, point) => sum + point.taskCount, 0), 6);
  assert.equal(taskHistoryTrend(rows, "30d", now).length, 10);
  assert.equal(taskHistoryRangeMs["30d"], 30 * 24 * hour);
  assert.equal(isTaskHistoryRange("24h"), true);
  assert.equal(isTaskHistoryRange("90d"), false);
});

test("任务中心打开时实时刷新，关闭面板后桌面端的事件通道替代轮询", () => {
  assert.equal(taskActivityPollInterval(true, true), TASK_ACTIVITY_POLL_MS);
  assert.equal(taskActivityPollInterval(true, false), TASK_ACTIVITY_POLL_MS);
  assert.equal(taskActivityPollInterval(false, true), null);
  assert.equal(taskActivityPollInterval(false, false), TASK_ACTIVITY_FALLBACK_POLL_MS);
});

test("任务中心显示后台队列组成与暂停原因，并按审批状态控制继续操作", () => {
  const base = {
    sessionId: "s1", status: "paused", updatedAt: "2026-12-15T10:00:00.000Z",
    recoveryCount: 0, approvalIds: [], activeWorkers: 0, queueRevision: 4
  };
  const paused = {
    ...base, queueCount: 3, queueWorkflowCount: 2, queuePaused: true, queuePausedReason: "编排已停止"
  };
  assert.deepEqual(queueActivitySummary(paused), {
    label: "3 条已暂停", composition: "2 个编排 · 1 条消息", reason: "编排已停止"
  });
  assert.equal(queueActivitySummary({ ...base, queueCount: 0 }), null);
  assert.deepEqual(queueActionMeta(paused), {
    op: "resume", label: "继续队列", disabled: false, title: "编排已停止"
  });
  assert.equal(queueActionMeta({ ...paused, status: "pending", approvalIds: ["a1"] }).disabled, true);
  assert.equal(queueActionMeta(paused, true).disabled, true);
  const missed = { ...paused, queuePausedReason: "本轮补充未送达，请转为排队或撤回" };
  assert.equal(queueActionMeta(missed).disabled, true);
  assert.equal(queueActionMeta(missed).title, "请先在会话中转为排队或撤回");
  assert.deepEqual(queueActionMeta({
    ...base, status: "running", queueCount: 1, queueWorkflowCount: 0, queuePaused: false
  }), {
    op: "pause", label: "暂停队列", disabled: false, title: "暂停该会话的后续待发项"
  });
  assert.equal(queueActionMeta({ ...base, queueCount: 0 }), null);
});

test("队列操作结果可直接同步任务中心的队列数量、修订号和暂停原因", () => {
  const workflow = { id: "w1", kind: "workflow", workflow: { prompt: "实现登录页" } };
  const message = { id: "m1", kind: "message", input: { content: "补充测试" } };
  assert.deepEqual(queueActivityPatch({
    sessionId: "s1", revision: 7, paused: "已手动暂停", items: [workflow, message]
  }), {
    queueCount: 2,
    queueRevision: 7,
    queuePaused: true,
    queuePausedReason: "已手动暂停",
    queueWorkflowCount: 1
  });
  assert.deepEqual(queueActivityPatch({
    sessionId: "s1", revision: 8, paused: null, items: [message]
  }), {
    queueCount: 1,
    queueRevision: 8,
    queuePaused: false,
    queuePausedReason: undefined,
    queueWorkflowCount: 0
  });
});
