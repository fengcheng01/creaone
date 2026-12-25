import assert from "node:assert/strict";
import test from "node:test";
import {
  PROJECT_CONTROL_LIVE_DEBOUNCE_MS,
  collectProjectTaskPages,
  createLiveOpenHandler,
  isCurrentLiveResponse,
  memoryBudgetPercent,
  pickLiveTaskDetail,
  resolveBotSelection,
  resolveTaskSelection,
  scheduleCatchUpPolicy,
  scheduleCursorSensitiveChange,
  updateEntityDraft,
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

test("异步详情响应按选中 ID、请求代次与修订号拒绝过期结果", () => {
  assert.equal(isCurrentLiveResponse("t1", "t1", 3, 3), true);
  assert.equal(isCurrentLiveResponse("t0", "t1", 3, 3), false, "切到 B 后 A 的晚到响应必须丢弃");
  assert.equal(isCurrentLiveResponse("t1", "t1", 2, 3), false, "被更新请求取代的旧代次必须丢弃");
  assert.equal(isCurrentLiveResponse("t1", null, 3, 3), false);
});

test("晚到低修订号不覆盖高修订号，高修订号仍可更新", () => {
  const current = task("t1", 5);
  assert.equal(pickLiveTaskDetail(current, task("t1", 4)), current, "revision 4 不得覆盖 revision 5");
  assert.equal(pickLiveTaskDetail(current, task("t1", 5)), current);
  const newer = task("t1", 6);
  assert.equal(pickLiveTaskDetail(current, newer), newer);
  const other = task("t2", 1);
  assert.equal(pickLiveTaskDetail(current, other), other, "切换实体后的新详情应正常接收");
});

test("实体草稿按任务独立保留：刷新/更新 B 不影响 A 未提交的验收编辑，清除仅影响对应实体", () => {
  const draftA = { c1: { status: "verified", evidence: "证据A", reason: "", operator: "" } };
  const draftB = { c1: { status: "waived", evidence: "", reason: "理由B", operator: "张三" } };
  let drafts = updateEntityDraft({}, "task-a", () => draftA);
  drafts = updateEntityDraft(drafts, "task-b", () => draftB);
  assert.deepEqual(drafts["task-a"], draftA);
  assert.deepEqual(drafts["task-b"], draftB);

  const unchanged = updateEntityDraft(drafts, "task-a", current => current);
  assert.equal(unchanged, drafts, "相同草稿对象不应触发重建");
  const afterClearB = updateEntityDraft(drafts, "task-b", () => undefined);
  assert.equal("task-b" in afterClearB, false);
  assert.equal(afterClearB["task-a"], draftA, "清除 B 的草稿必须保留 A 的编辑");
});

test("组合校验：切换选中后旧实体响应与低修订号响应均不覆盖当前详情草稿状态", () => {
  let detail = task("task-a", 5);
  const apply = (incoming, selectedId, generation, latest) => {
    if (!isCurrentLiveResponse(incoming.id, selectedId, generation, latest)) return;
    detail = pickLiveTaskDetail(detail, incoming);
  };
  apply(task("task-a", 4), "task-a", 2, 2);
  assert.equal(detail.revision, 5, "晚到的 revision 4 不得覆盖 revision 5");
  apply(task("task-b", 1), "task-b", 3, 3);
  assert.equal(detail.id, "task-b");
  apply(task("task-a", 6), "task-b", 4, 4);
  assert.equal(detail.id, "task-b", "切到 B 后 A 的晚到响应必须丢弃");
});

test("SSE 首次建连不重复刷新，断线重连后的再次 onOpen 必刷新一次", () => {
  let refreshes = 0;
  const handleOpen = createLiveOpenHandler(() => { refreshes += 1; });
  handleOpen();
  assert.equal(refreshes, 0, "首次建连由页面初始化拉取，不应重复刷新");
  handleOpen();
  assert.equal(refreshes, 1, "重连成功必须兜底刷新");
  handleOpen();
  assert.equal(refreshes, 2);
});

test("实时刷新沿新游标补齐已加载任务页，不截断第 2、3 页", async () => {
  const pages = new Map([
    [undefined, { items: [task("t1", 1), task("t2", 1)], total: 6, nextBefore: "p2" }],
    ["p2", { items: [task("t3", 1), task("t4", 1)], total: 6, nextBefore: "p3" }],
    ["p3", { items: [task("t5", 1), task("t6", 1)], total: 6 }],
  ]);
  const calls = [];
  const result = await collectProjectTaskPages(async before => {
    calls.push(before);
    return pages.get(before);
  }, 6);
  assert.deepEqual(calls, [undefined, "p2", "p3"]);
  assert.deepEqual(result.items.map(item => item.id), ["t1", "t2", "t3", "t4", "t5", "t6"]);
  assert.equal(result.nextBefore, undefined);
});

test("记忆预算进度按单桶上限计算且封顶 100%，上限为零时返回 0", () => {
  assert.equal(memoryBudgetPercent(1000, 2000), 50);
  assert.equal(memoryBudgetPercent(2500, 2000), 100);
  assert.equal(memoryBudgetPercent(100, 0), 0);
});

test("计划编辑仅在存在旧游标且目标分支或审查类型变化时要求确认重置", () => {
  const schedule = {
    jobKind: "incremental_review", targetRef: "main", lastSuccessfulCursor: "a".repeat(40),
  };
  assert.equal(scheduleCursorSensitiveChange(schedule, {
    jobKind: "incremental_review", targetRef: "release",
  }), true);
  assert.equal(scheduleCursorSensitiveChange(schedule, {
    jobKind: "regression", targetRef: "main",
  }), true);
  assert.equal(scheduleCursorSensitiveChange(schedule, {
    jobKind: "incremental_review", targetRef: "main",
  }), false, "只改时间或提示词时保留游标");
  assert.equal(scheduleCursorSensitiveChange({ ...schedule, lastSuccessfulCursor: null }, {
    jobKind: "regression", targetRef: "release",
  }), false, "没有旧游标时无需重置询问");
});

test("编辑计划继承原补跑策略，新建计划才默认 latest", () => {
  assert.equal(scheduleCatchUpPolicy({ catchUpPolicy: "skip" }), "skip");
  assert.equal(scheduleCatchUpPolicy({ catchUpPolicy: "latest" }), "latest");
  assert.equal(scheduleCatchUpPolicy(null), "latest");
  assert.equal(scheduleCatchUpPolicy(undefined), "latest");
});
