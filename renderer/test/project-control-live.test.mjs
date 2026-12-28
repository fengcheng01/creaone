import assert from "node:assert/strict";
import test from "node:test";
import {
  PROJECT_CONTROL_LIVE_DEBOUNCE_MS,
  collectProjectTaskPages,
  createLiveOpenHandler,
  isCurrentLiveResponse,
  isTaskDetailActionable,
  memoryBudgetPercent,
  pickLiveTaskDetail,
  reconcileCriterionResolutions,
  resolveTaskSelection,
  updateEntityDraft,
} from "../src/utils/projectControlLive.ts";

const task = (id, revision) => ({ id, revision, title: id });

test("SSE 局部刷新防抖窗口固定为 150ms，刷新不重建本地草稿对象", () => {
  assert.equal(PROJECT_CONTROL_LIVE_DEBOUNCE_MS, 150);
  const current = task("t1", 3);
  assert.equal(pickLiveTaskDetail(current, task("t1", 3)), current, "同修订号必须保留当前对象，避免覆盖未保存编辑");
  const newer = task("t1", 4);
  assert.equal(pickLiveTaskDetail(current, newer), newer, "修订号变化才替换详情快照");
  assert.equal(pickLiveTaskDetail(null, newer), newer);
});

test("任务卡归档/过滤后不重新选中已归档项；分页追加保留当前选中", () => {
  assert.equal(resolveTaskSelection("archived", ["t2"]), "t2");
  assert.equal(resolveTaskSelection("archived", []), null);
  assert.equal(resolveTaskSelection("t2", ["t4"], { append: true }), "t2", "分页追加时即使首屏列表变化也保留用户当前选中");
  assert.equal(resolveTaskSelection(null, ["t1", "t2"], { focusedId: "t2" }), "t2");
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

test("R01 仅当选中 ID 与就绪详情 ID 严格一致时才允许执行写操作", () => {
  const taskA = task("task-a", 1);
  assert.equal(isTaskDetailActionable("task-a", { status: "ready", task: taskA }), true);
  assert.equal(isTaskDetailActionable("task-b", { status: "ready", task: taskA }), false);
  assert.equal(isTaskDetailActionable("task-b", { status: "error", task: null, error: "fail" }), false);
  assert.equal(isTaskDetailActionable("task-b", { status: "loading", task: null }), false);
});

test("R07 collectProjectTaskPages 始终沿用首屏 total，游标停滞或无新增时终止", async () => {
  // 模拟服务端后续页返回缩水 total，收集器必须保留首屏 100
  const shrinking = new Map([
    [undefined, { items: [task("t1", 1), task("t2", 1)], total: 100, nextBefore: "p2" }],
    ["p2", { items: [task("t3", 1)], total: 50, nextBefore: "p3" }],
  ]);
  const res = await collectProjectTaskPages(async before => shrinking.get(before), 3);
  assert.equal(res.total, 100);
  assert.deepEqual(res.items.map(item => item.id), ["t1", "t2", "t3"]);

  // 模拟无新增唯一项时立即停止并清空 nextBefore
  const stalled = new Map([
    [undefined, { items: [task("t1", 1)], total: 2, nextBefore: "p2" }],
    ["p2", { items: [task("t1", 1)], total: 2, nextBefore: "p3" }],
  ]);
  const resStalled = await collectProjectTaskPages(async before => stalled.get(before), 5);
  assert.deepEqual(resStalled.items.map(item => item.id), ["t1"]);
  assert.equal(resStalled.nextBefore, undefined);
});

test("F01 reconcileCriterionResolutions 在条件改写、删除或状态变化时失效旧草稿", () => {
  const criteria = [
    { id: "c1", text: "新条件文本", status: "unverified" },
    { id: "c2", text: "保持不变", status: "unverified" },
    { id: "c3", text: "已验证条件", status: "verified" },
  ];
  const draft = {
    c1: { status: "verified", evidence: "旧证据", reason: "", operator: "", criterionText: "旧条件文本" },
    c2: { status: "waived", evidence: "", reason: "原因", operator: "张三", criterionText: "保持不变" },
    c3: { status: "verified", evidence: "e3", reason: "", operator: "", criterionText: "已验证条件" },
    c4: { status: "verified", evidence: "已删除项", reason: "", operator: "", criterionText: "已删除" },
  };
  const { next, invalidatedIds } = reconcileCriterionResolutions(criteria, draft);
  assert.deepEqual(invalidatedIds.sort(), ["c1", "c3", "c4"]);
  assert.deepEqual(Object.keys(next), ["c2"]);
  assert.equal(next.c2, draft.c2);

  // 无变更时保持原引用
  const stable = reconcileCriterionResolutions([{ id: "c2", text: "保持不变", status: "unverified" }], { c2: draft.c2 });
  assert.equal(stable.invalidatedIds.length, 0);
});

test("F04 resolveTaskSelection 在显式 focusedId 不在首屏时绝不回退到首项", () => {
  assert.equal(resolveTaskSelection("task-a", ["task-a", "task-b"], { focusedId: "task-z" }), "task-z");
  assert.equal(resolveTaskSelection(null, ["task-a", "task-b"], { focusedId: "task-z" }), "task-z");
  assert.equal(resolveTaskSelection("task-z", ["task-a", "task-b"], { focusedId: "task-z" }), "task-z");
  assert.equal(resolveTaskSelection("task-a", ["task-a", "task-b"], { focusedId: "   " }), "task-a");
});
