import assert from "node:assert/strict";
import test from "node:test";
import {
  overviewStatusTone,
  sessionOverviewStatus,
  summarizeAgentTasks,
} from "../src/utils/sessionOverview.ts";
import {
  confirmDiscardUnsavedChanges,
  createExclusiveAsyncGate,
  registerUnsavedChangesGuard,
} from "../src/utils/unsavedChanges.ts";
import { focusAdjacentButton } from "../src/utils/buttonNavigation.ts";
import { resolveEscapeLayer } from "../src/utils/keyboardLayers.ts";

const baseOverview = {
  handoff: false,
  recoveryCount: 0,
  synced: true,
  approvals: 0,
  paused: false,
  running: false,
};

test("P1-1 概览状态覆盖失败/中断/停止中/已暂停/已取消，不再误报空闲", () => {
  assert.equal(sessionOverviewStatus({ ...baseOverview, activityStatus: "failed" }), "失败");
  assert.equal(sessionOverviewStatus({ ...baseOverview, activityStatus: "interrupted" }), "已中断");
  assert.equal(sessionOverviewStatus({ ...baseOverview, activityStatus: "cancelled" }), "已取消");
  assert.equal(sessionOverviewStatus({ ...baseOverview, activityStatus: "paused" }), "已暂停");
  assert.equal(
    sessionOverviewStatus({ ...baseOverview, running: true, stopping: true }),
    "正在停止",
  );
  assert.equal(sessionOverviewStatus({ ...baseOverview, unverified: true }), "已完成 · 待核验");
  // 正常路径守卫：无异常时仍是空闲/运行中
  assert.equal(sessionOverviewStatus(baseOverview), "空闲");
  assert.equal(sessionOverviewStatus({ ...baseOverview, running: true }), "运行中");
  assert.equal(sessionOverviewStatus({ ...baseOverview, activityStatus: "completed" }), "空闲");
});

test("P1-1 概览优先级：接管>未同步>待核对>待审批>失败/中断>待核验>停止中>暂停>运行", () => {
  const all = {
    ...baseOverview,
    handoff: true,
    synced: false,
    recoveryCount: 1,
    approvals: 1,
    activityStatus: "failed",
    unverified: true,
    stopping: true,
    paused: true,
    running: true,
  };
  assert.equal(sessionOverviewStatus(all), "待接管");
  assert.equal(sessionOverviewStatus({ ...all, handoff: false }), "待核对 · 状态未同步");
  // 未知（未同步）不得被已知失败覆盖成确定结论
  assert.equal(
    sessionOverviewStatus({ ...all, handoff: false, synced: true }),
    "待核对",
  );
  assert.equal(
    sessionOverviewStatus({ ...all, handoff: false, synced: true, recoveryCount: 0 }),
    "待审批",
  );
  assert.equal(
    sessionOverviewStatus({ ...all, handoff: false, synced: true, recoveryCount: 0, approvals: 0 }),
    "失败",
  );
  assert.equal(
    sessionOverviewStatus({
      ...all, handoff: false, synced: true, recoveryCount: 0, approvals: 0,
      activityStatus: "completed",
    }),
    "已完成 · 待核验",
  );
  assert.equal(
    sessionOverviewStatus({
      ...all, handoff: false, synced: true, recoveryCount: 0, approvals: 0,
      activityStatus: "running", unverified: false,
    }),
    "正在停止",
  );
  assert.equal(
    sessionOverviewStatus({
      ...all, handoff: false, synced: true, recoveryCount: 0, approvals: 0,
      activityStatus: "running", unverified: false, stopping: false,
    }),
    "队列已暂停",
  );
});

test("P1-1 协作任务计数包含失败，状态色调区分危险/注意/就绪/未同步", () => {
  const counts = summarizeAgentTasks([
    { status: "queued" }, { status: "running" }, { status: "completed" },
    { status: "merged" }, { status: "failed" }, { status: "failed" },
    { status: "cancelled" }, { status: "discarded" },
  ]);
  assert.deepEqual(counts, { queued: 1, running: 1, completed: 2, failed: 2 });
  assert.equal(overviewStatusTone("失败"), "danger");
  assert.equal(overviewStatusTone("已中断"), "danger");
  assert.equal(overviewStatusTone("待审批"), "attention");
  assert.equal(overviewStatusTone("待核对 · 状态未同步"), "stale");
  assert.equal(overviewStatusTone("运行中"), "ready");
  assert.equal(overviewStatusTone("空闲"), "ready");
});

test("P0-1 未保存门禁串行化：确认进行中第二次离开请求被拒绝，结束后恢复", async () => {
  const gate = createExclusiveAsyncGate();
  let release;
  const first = gate.run(() => new Promise(resolve => { release = resolve; }));
  let secondRan = false;
  const second = await gate.run(async () => { secondRan = true; });
  assert.equal(second, false);
  assert.equal(secondRan, false);
  release(true);
  assert.equal(await first, true);
  // 正常路径：空闲时照常执行
  assert.equal(await gate.run(async () => "ok"), "ok");
  // 异常后门禁必须释放，不能永久锁死设置页
  await assert.rejects(gate.run(async () => { throw new Error("boom"); }));
  assert.equal(await gate.run(async () => 1), 1);
});

test("P0-1 无脏草稿时离开确认直接放行（正常路径守卫）", async () => {
  assert.equal(await confirmDiscardUnsavedChanges("settings"), true);
  const unregister = registerUnsavedChangesGuard(() => false, "干净表单", "settings");
  try {
    assert.equal(await confirmDiscardUnsavedChanges("settings"), true);
  } finally {
    unregister();
  }
});

function fakeButtonGroup(count) {
  const focused = [];
  const buttons = Array.from({ length: count }, (_, i) => ({
    focus: () => focused.push(i),
  }));
  const press = (key, index, orientation) => {
    let prevented = false;
    focusAdjacentButton({
      key,
      target: buttons[index],
      currentTarget: { querySelectorAll: () => buttons },
      nativeEvent: {},
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {},
    }, orientation);
    return prevented;
  };
  return { focused, press };
}

test("P1-3 纵向菜单支持上下/Home/End 且循环，横向组行为不变", () => {
  const menu = fakeButtonGroup(4);
  assert.equal(menu.press("ArrowDown", 0, "vertical"), true);
  assert.equal(menu.press("ArrowDown", 3, "vertical"), true);
  assert.equal(menu.press("ArrowUp", 0, "vertical"), true);
  assert.equal(menu.press("Home", 2, "vertical"), true);
  assert.equal(menu.press("End", 1, "vertical"), true);
  assert.deepEqual(menu.focused, [1, 0, 3, 0, 3]);
  // 纵向菜单不响应左右键，横向组不响应上下键（正常路径守卫）
  assert.equal(menu.press("ArrowRight", 0, "vertical"), false);
  const row = fakeButtonGroup(3);
  assert.equal(row.press("ArrowRight", 2), true);
  assert.equal(row.press("ArrowLeft", 0), true);
  assert.equal(row.press("ArrowDown", 0), false);
  assert.deepEqual(row.focused, [0, 2]);
});

test("P1-6 Esc 分层：弹窗>菜单>抽屉，逐层关闭不吞键", () => {
  assert.equal(resolveEscapeLayer({ dialogOpen: true, menuOpen: true, drawerOpen: true }), "dialog");
  assert.equal(resolveEscapeLayer({ dialogOpen: false, menuOpen: true, drawerOpen: true }), "menu");
  assert.equal(resolveEscapeLayer({ dialogOpen: false, menuOpen: false, drawerOpen: true }), "drawer");
  assert.equal(resolveEscapeLayer({ dialogOpen: false, menuOpen: true, drawerOpen: false }), "menu");
  assert.equal(resolveEscapeLayer({ dialogOpen: false, menuOpen: false, drawerOpen: false }), null);
});

import {
  clearSessionPanelState,
  resolveFirstVisitPanelWidth,
  resolveFirstVisitRightTab,
  sessionPanelStorageKey,
  writeSessionPanelState,
} from "../src/utils/sessionWorkspaceState.ts";
import { searchSettingsItems } from "../src/utils/settingsSearch.ts";

test("P1-2/P1-4 首次访问用产品默认值，不继承上个会话标签与宽度", () => {
  assert.equal(resolveFirstVisitRightTab(null), "overview");
  assert.equal(resolveFirstVisitRightTab("browser"), "browser");
  assert.equal(resolveFirstVisitPanelWidth(null), null);
  assert.equal(resolveFirstVisitPanelWidth(520), 520);
});

test("P1-4 删除会话清理其 session-ui 键，不误伤其他会话与无关键", () => {
  const store = new Map();
  const storage = {
    get length() { return store.size; },
    key: i => [...store.keys()][i] ?? null,
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: k => store.delete(k),
  };
  writeSessionPanelState(storage, "s-1", "right-tab", "browser");
  writeSessionPanelState(storage, "s-1", "table-search", "x");
  writeSessionPanelState(storage, "s-2", "right-tab", "diff");
  storage.setItem("creaone:right-panel-width:s-1", "520");
  storage.setItem("unrelated", "keep");
  const removed = clearSessionPanelState(storage, "s-1");
  assert.equal(removed, 3);
  assert.equal(storage.getItem(sessionPanelStorageKey("s-1", "right-tab")), null);
  assert.equal(storage.getItem("creaone:right-panel-width:s-1"), null);
  assert.equal(storage.getItem(sessionPanelStorageKey("s-2", "right-tab")), '"diff"');
  assert.equal(storage.getItem("unrelated"), "keep");
  // 正常路径：删不存在的会话不报错、返回 0
  assert.equal(clearSessionPanelState(storage, "nope"), 0);
});

test("P1-8 设置搜索直达具体设置项（10 个高频项）", () => {
  const cases = [
    ["代理", "orchestration"],
    ["字号", "appearance"],
    ["字体大小", "appearance"],
    ["托盘", "preferences"],
    ["低内存", "preferences"],
    ["默认引擎", "preferences"],
    ["审批", "preferences"],
    ["快捷键", "shortcuts"],
    ["MCP 共享", "mcp"],
    ["检查更新", "about"],
    ["主题", "appearance"],
    ["电脑操作", "preferences"],
  ];
  for (const [query, tab] of cases) {
    const results = searchSettingsItems(query);
    assert.ok(results.length > 0, `搜「${query}」应有设置项结果`);
    assert.equal(results[0].tab, tab, `搜「${query}」首结果分类`);
    assert.ok(results[0].anchor.length > 0);
  }
  // 无此设置时不虚构结果
  assert.deepEqual(searchSettingsItems("不存在的设置xyz"), []);
  assert.deepEqual(searchSettingsItems("  "), []);
});
