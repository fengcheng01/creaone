import test from "node:test";
import assert from "node:assert/strict";
import { buildVersionScheduleInput } from "../src/utils/versionStorage.ts";
import { schemas } from "../../src/shared/contract.ts";

test("定时清理策略只提交可写字段并通过严格接口校验", () => {
  const current = {
    enabled: false,
    intervalHours: 24,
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
  const schedule = buildVersionScheduleInput(current, { enabled: true, intervalHours: 12 });
  assert.deepEqual(schedule, { enabled: true, intervalHours: 12, quotaOnly: false, notify: true });
  assert.equal(schemas.versionStorage.safeParse({ action: "schedule", scope: "all", schedule }).success, true);
  assert.equal(schemas.versionStorage.safeParse({
    action: "schedule", scope: "all", schedule: { ...current, ...schedule },
  }).success, false);
});
