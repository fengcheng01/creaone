import test from "node:test";
import assert from "node:assert/strict";
import { buildVersionScheduleInput } from "../src/utils/versionStorage.ts";
import { schemas } from "../../src/shared/contract.ts";

test("定时清理策略只提交可写字段并通过严格接口校验", () => {
  const current = {
    enabled: false,
    mode: "interval",
    intervalHours: 24,
    dailyTime: "03:00",
    timeZone: "Asia/Shanghai",
    quotaOnly: false,
    notify: true,
    lastRunAt: "2026-12-14T12:00:00.000Z",
    nextRunAt: "2026-12-15T12:00:00.000Z",
    lastResult: {
      at: "2026-12-14T12:00:00.000Z",
      trigger: "manual",
      status: "empty",
      removed: 0,
      released: 0,
      message: "没有可清理副本",
    },
  };
  const schedule = buildVersionScheduleInput(current, {
    enabled: true, mode: "daily", intervalHours: 12, dailyTime: "09:30", timeZone: "America/New_York",
  });
  assert.deepEqual(schedule, {
    enabled: true, mode: "daily", intervalHours: 12, dailyTime: "09:30",
    timeZone: "America/New_York", quotaOnly: false, notify: true,
  });
  assert.equal(schemas.versionStorage.safeParse({ action: "schedule", scope: "all", schedule }).success, true);
  assert.equal(schemas.versionStorage.safeParse({
    action: "schedule", scope: "all", schedule: { ...schedule, dailyTime: "25:00" },
  }).success, false);
  assert.equal(schemas.versionStorage.safeParse({
    action: "schedule", scope: "all", schedule: { ...current, ...schedule },
  }).success, false);
  assert.equal(schemas.versionStorage.safeParse({
    action: "run", scope: "all", runTrigger: "schedule", scheduledFor: "2026-12-14T01:30:00.000Z",
  }).success, true);
  assert.equal(schemas.versionReminderRecord.safeParse({
    signature: "a".repeat(64), channel: "system",
  }).success, true);
  assert.equal(schemas.versionReminderRecord.safeParse({
    signature: "short", channel: "email",
  }).success, false);
});
