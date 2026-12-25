import assert from "node:assert/strict";
import test from "node:test";
import { replyEndTime, terminalEndedAt } from "../src/utils/chatUi.ts";
import { isRegularDateSeries, isolatedValue } from "../src/utils/chartDisplay.ts";

test("回复按相对日期显示结束时间，悬停内容始终精确到秒", () => {
  const now = new Date(2026, 11, 25, 0, 5, 0).getTime();
  const endedAt = new Date(2026, 11, 25, 8, 3, 7).toISOString();
  assert.deepEqual(replyEndTime({ endedAt }, now), { clock: "08:03", label: "回复结束于 2026-12-25 08:03:07" });
  assert.equal(replyEndTime({ endedAt: new Date(2026, 11, 24, 23, 59, 10).toISOString() }, now).clock, "昨天 23:59");
  assert.equal(replyEndTime({ endedAt: new Date(2026, 11, 23, 12, 30, 0).toISOString() }, now).clock, "前天 12:30");
  assert.equal(replyEndTime({ endedAt: new Date(2026, 11, 19, 12, 30, 0).toISOString() }, now).clock, "12-19 12:30");
  assert.equal(replyEndTime({ endedAt: new Date(2026, 11, 18, 12, 30, 0).toISOString() }, now).clock, "2026-12-18 12:30");
  assert.equal(replyEndTime({ endedAt: new Date(2025, 11, 24, 12, 30, 0).toISOString() }, now).clock, "2025-12-24 12:30");
  assert.equal(replyEndTime({ endedAt, isStreaming: true }), null);
  assert.equal(replyEndTime({ endedAt: "invalid" }), null);
  assert.equal(replyEndTime({}), null);
});

test("实时终态只采用服务端提供的合法结束时间，缺失或非法值不显示", () => {
  const createdAt = "2026-12-25T00:03:07.000Z";
  assert.equal(terminalEndedAt(createdAt), createdAt);
  assert.equal(terminalEndedAt(undefined), undefined);
  assert.equal(terminalEndedAt(null), undefined);
  assert.equal(terminalEndedAt(""), undefined);
  assert.equal(terminalEndedAt("not-a-date"), undefined);
  assert.equal(replyEndTime({ endedAt: terminalEndedAt("not-a-date"), isStreaming: false }), null);
});

test("仅有序、等间隔日期可以平滑，保留缺失项和普通类别的边界", () => {
  assert.ok(isRegularDateSeries(["12/12", "12/13", "12/14"]));
  assert.ok(isRegularDateSeries(["2024-02-28", "2024-02-29", "2024-03-01"]));
  assert.ok(isRegularDateSeries(["12/14", "12/13", "12/12"]));
  for (const labels of [
    [], ["甲", "乙", "丙"], ["12/12", "12/13", "12/15"], ["12/14", "12/12", "12/13"],
    ["12/13", "12/13", "12/13"], ["2023-02-27", "2023-02-28", "2023-02-29"]
  ]) assert.equal(isRegularDateSeries(labels), false);
});

test("空值分隔的孤立点可见，零也属于有效值", () => {
  const values = [0, null, 3, 2, null, 5, null, 7];
  assert.deepEqual(values.map((_, i) => isolatedValue(values, i)), [true, false, false, false, false, true, false, true]);
});
