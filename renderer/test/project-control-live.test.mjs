import assert from "node:assert/strict";
import test from "node:test";
import {
  PROJECT_CONTROL_LIVE_DEBOUNCE_MS,
  pickLiveTaskDetail,
  resolveBotSelection,
  resolveTaskSelection,
} from "../src/utils/projectControlLive.ts";
import { nextScheduleDuePreview } from "../src/utils/schedulePreview.ts";
import { nextScheduleDue } from "../../src/shared/project-control.ts";

const bot = (id) => ({ id, name: id });
const task = (id, revision) => ({ id, revision, title: id });

test("SSE 局部刷新防抖窗口固定为 150ms，刷新不重建本地草稿对象", () => {
  assert.equal(PROJECT_CONTROL_LIVE_DEBOUNCE_MS, 150);
  const current = task("t1", 3);
  assert.equal(pickLiveTaskDetail(current, task("t1", 3)), current, "同修订号必须保留当前对象，避免覆盖未保存编辑");
  const newer = task("t1", 4);
  assert.equal(pickLiveTaskDetail(current, newer), newer, "修订号变化才替换详情快照");
  assert.equal(pickLiveTaskDetail(null, newer), newer);
});

test("Bot 归档后从列表移除：清除已归档选中并回退到首个可用 Bot，空列表回空", () => {
  assert.equal(resolveBotSelection("archived", [bot("kept")]), "kept");
  assert.equal(resolveBotSelection("archived", []), null, "没有可用 Bot 时不得保留已归档选中");
  assert.equal(resolveBotSelection("kept", [bot("kept"), bot("other")]), "kept");
  assert.equal(resolveBotSelection("archived", [bot("kept"), bot("other")], "other"), "other");
});

test("任务卡归档/过滤后不重新选中已归档项；分页追加保留当前选中", () => {
  assert.equal(resolveTaskSelection("archived", ["t2"]), "t2");
  assert.equal(resolveTaskSelection("archived", []), null);
  assert.equal(resolveTaskSelection("t2", ["t4"], { append: true }), "t2", "分页追加时即使首屏列表变化也保留用户当前选中");
  assert.equal(resolveTaskSelection(null, ["t1", "t2"], { focusedId: "t2" }), "t2");
});

test("渲染端计划预览与后端 nextScheduleDue 在主要规则上保持一致", () => {
  const after = new Date("2026-12-25T10:00:00.000Z");
  const rules = [
    { scheduleType: "daily", time: "09:00" },
    { scheduleType: "weekdays", time: "09:00" },
    { scheduleType: "weekly", time: "17:00", weekdays: [1, 3, 5] },
  ];
  for (const rule of rules) {
    assert.equal(
      nextScheduleDuePreview(rule, "Asia/Shanghai", after),
      nextScheduleDue(rule, "Asia/Shanghai", after),
    );
  }
});
