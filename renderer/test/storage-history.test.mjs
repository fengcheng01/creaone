import test from "node:test";
import assert from "node:assert/strict";
import {
  filterReminderHistory, filterScheduleHistory,
} from "../src/utils/storageHistory.ts";

const scheduleEntry = (id, overrides = {}) => ({
  id, scheduledFor: null, startedAt: "2026-12-14T12:00:00.000Z", trigger: "schedule",
  status: "cleaned", removed: 1, released: 8, message: id, catchUp: false, missedCount: 1,
  retryAttempt: 0, nextRetryAt: null, ...overrides,
});

test("执行历史可按结果和自动重试筛选并保留原始顺序", () => {
  const entries = [
    scheduleEntry("clean"),
    scheduleEntry("failed", { status: "failed", retryAttempt: 1, nextRetryAt: "2026-12-14T12:05:00.000Z" }),
    scheduleEntry("retry-clean-and-clean", { retryAttempt: 2 }),
    scheduleEntry("manual", { trigger: "manual", status: "empty", removed: 0, released: 0 }),
  ];
  assert.equal(filterScheduleHistory(entries, "all").length, 4);
  assert.deepEqual(filterScheduleHistory(entries, "failed").map(item => item.id), ["failed"]);
  assert.deepEqual(filterScheduleHistory(entries, "empty").map(item => item.id), ["manual"]);
  assert.deepEqual(filterScheduleHistory(entries, "retry").map(item => item.id),
    ["failed", "retry-clean-and-clean"]);
});

test("提醒历史可按系统通知和应用内渠道筛选", () => {
  const entries = [
    { id: "system", createdAt: "2026-12-14T12:00:00.000Z", kind: "eligible", message: "系统", channel: "system", signature: "a" },
    { id: "in-app", createdAt: "2026-12-14T11:00:00.000Z", kind: "quota", message: "应用内", channel: "in-app", signature: "b" },
  ];
  assert.deepEqual(filterReminderHistory(entries, "all").map(item => item.id), ["system", "in-app"]);
  assert.deepEqual(filterReminderHistory(entries, "system").map(item => item.id), ["system"]);
  assert.deepEqual(filterReminderHistory(entries, "in-app").map(item => item.id), ["in-app"]);
});
