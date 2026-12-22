/** 上下文衔接状态的文案、色调与归并单元测试 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  applyContextStatus,
  clearContextStatus,
  contextStatusLabel,
  contextStatusLines,
  contextStatusTone
} from "../src/utils/contextStatus.ts";

const status = (kind, state, extra = {}) => ({
  sessionId: "s1",
  kind,
  state,
  harnessId: "creaone-native",
  at: "2026-12-19T08:00:00.000Z",
  ...extra
});

test("状态文案区分压缩、续接与交接，只描述已经发生的事", () => {
  assert.equal(contextStatusLabel(undefined), "");
  assert.equal(contextStatusLabel(status("compaction", "running")), "正在整理（压缩）…");
  assert.equal(contextStatusLabel(status("compaction", "completed")), "压缩完成");
  assert.equal(contextStatusLabel(status("compaction", "failed")), "压缩失败");
  assert.equal(contextStatusLabel(status("resume", "completed")), "已续接原线程");
  assert.equal(contextStatusLabel(status("resume", "failed")), "续接失败，已新开线程");
  assert.equal(contextStatusLabel(status("handoff", "completed")), "已交接上下文");
  assert.equal(contextStatusLabel(status("handoff", "failed")), "交接降级，已精简上下文");
});

test("色调按结果区分：进行中、完成、失败", () => {
  assert.equal(contextStatusTone(undefined), undefined);
  assert.equal(contextStatusTone(status("compaction", "running")), "running");
  assert.equal(contextStatusTone(status("resume", "completed")), "ok");
  assert.equal(contextStatusTone(status("resume", "failed")), "failed");
});

test("提示如实说明外部引擎不报告自身压缩进度，没有事件时不编造状态", () => {
  assert.deepEqual(contextStatusLines(undefined, "creaone-native"), []);
  assert.deepEqual(contextStatusLines(undefined, "codex"),
    ["外部引擎自身的上下文整理不向 CreaOne 报告进度；这里的压缩由 CreaOne 整理本地会话记录"]);
  const lines = contextStatusLines(status("resume", "failed", { detail: "引擎未能续接原线程，已新建引擎线程。" }), "codex");
  assert.deepEqual(lines, [
    "上下文续接：续接失败，已新开线程",
    "引擎未能续接原线程，已新建引擎线程。",
    "外部引擎自身的上下文整理不向 CreaOne 报告进度；这里的压缩由 CreaOne 整理本地会话记录"
  ]);
  // 没有说明时不留空行。
  assert.deepEqual(contextStatusLines(status("compaction", "completed"), "creaone-native"), ["上下文压缩：压缩完成"]);
});

test("每个会话只保留最近一次状态，新一轮开始时清掉上一轮的结论", () => {
  const first = applyContextStatus({}, status("compaction", "running"));
  assert.deepEqual(Object.keys(first), ["s1"]);
  const second = applyContextStatus(first, status("compaction", "completed", { detail: "归档 2 条历史消息" }));
  assert.equal(second.s1.state, "completed");
  assert.equal(first.s1.state, "running");
  const other = applyContextStatus(second, status("resume", "completed", { sessionId: "s2", harnessId: "codex" }));
  assert.deepEqual(Object.keys(other).sort(), ["s1", "s2"]);
  assert.deepEqual(clearContextStatus(other, "s1"), { s2: other.s2 });
  // 没有记录的会话不改动已有内容。
  assert.deepEqual(clearContextStatus(other, "missing"), other);
});
