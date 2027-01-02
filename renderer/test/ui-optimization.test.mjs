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
import { collectNavigableButtons, focusAdjacentButton } from "../src/utils/buttonNavigation.ts";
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

function fakeNode(tagName, children = [], attributes = {}) {
  return {
    tagName,
    children,
    hidden: false,
    disabled: false,
    getAttribute: name => Object.hasOwn(attributes, name) ? attributes[name] : null,
  };
}

function fakeButtonGroup(count) {
  let focused;
  const buttons = Array.from({ length: count }, (_, index) => ({
    ...fakeNode("BUTTON"),
    focus: () => focused.push(index),
  }));
  focused = [];
  const currentTarget = fakeNode("DIV", buttons);
  const press = (key, index, orientation) => {
    let prevented = false;
    focusAdjacentButton({
      key,
      target: buttons[index],
      currentTarget,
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

test("P2 横向标签组穿透包装层定位“更多”，并排除展开的菜单项", () => {
  const focused = [];
  const makeButton = label => ({
    ...fakeNode("BUTTON"),
    label,
    focus: () => focused.push(label),
  });
  const overview = makeButton("概览");
  const diff = makeButton("变更");
  const more = makeButton("更多");
  const menuItem = makeButton("浏览器");
  const menu = fakeNode("DIV", [menuItem], { role: "menu" });
  const moreWrap = fakeNode("DIV", [more, menu]);
  const root = fakeNode("DIV", [overview, diff, moreWrap]);

  assert.deepEqual(collectNavigableButtons(root), [overview, diff, more]);

  const press = (key, target) => {
    let prevented = false;
    focusAdjacentButton({
      key,
      target,
      currentTarget: root,
      nativeEvent: {},
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {},
    });
    assert.equal(prevented, true);
  };
  press("ArrowRight", diff);
  press("ArrowRight", more);
  press("ArrowLeft", overview);
  assert.deepEqual(focused, ["更多", "概览", "更多"]);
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
    assert.ok(results[0].id.length > 0);
  }
  // 无此设置时不虚构结果
  assert.deepEqual(searchSettingsItems("不存在的设置xyz"), []);
  assert.deepEqual(searchSettingsItems("  "), []);
});

// ---- PR #10 复审 5 点回归（P1 三点） ----
import { readFileSync, readdirSync } from "node:fs";
import { isUserConfiguredSceneDefault } from "../src/utils/sessionWorkspaceState.ts";
import { SETTINGS_SEARCH_ITEMS } from "../src/utils/settingsSearch.ts";

const readSource = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("复审P1-1 活动数据 stale 时概览标记未同步，不拿旧失败状态误导", () => {
  // 活动接口失败后侧栏已隐藏旧状态，右栏概览必须同样按未知处理
  assert.equal(
    sessionOverviewStatus({ ...baseOverview, activityStatus: "failed", activityStale: true }),
    "待核对 · 状态未同步",
  );
  assert.equal(
    sessionOverviewStatus({ ...baseOverview, activityStatus: "running", running: true, activityStale: true }),
    "待核对 · 状态未同步",
  );
  assert.equal(overviewStatusTone("待核对 · 状态未同步"), "stale");
  // 正常路径守卫：数据新鲜时失败仍报失败、空闲仍报空闲
  assert.equal(
    sessionOverviewStatus({ ...baseOverview, activityStatus: "failed", activityStale: false }),
    "失败",
  );
  assert.equal(sessionOverviewStatus({ ...baseOverview, activityStale: false }), "空闲");
  // 接线守卫：RightPanel 必须消费 TaskCenter 的 stale 新鲜度，而非只读活动快照
  const rightPanel = readSource("../src/components/RightPanel.tsx");
  assert.match(rightPanel, /useTaskActivityState/);
  assert.match(rightPanel, /activityStale/);
});

test("复审P1-2 设置搜索按稳定 ID 定位，每个索引项都有唯一 ID 且页面挂了对应锚点", () => {
  const ids = SETTINGS_SEARCH_ITEMS.map(item => item.id);
  assert.ok(ids.every(id => typeof id === "string" && id.length > 0), "每个设置项须有稳定 ID");
  assert.equal(new Set(ids).size, ids.length, "设置项 ID 不得重复");
  const componentsDir = new URL("../src/components/", import.meta.url);
  const sources = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(new URL(entry.name + "/", dir));
      else if (entry.name.endsWith(".tsx")) sources.push(readFileSync(new URL(entry.name, dir), "utf8"));
    }
  };
  walk(componentsDir);
  const allSource = sources.join("\n");
  for (const item of SETTINGS_SEARCH_ITEMS) {
    assert.ok(
      allSource.includes(`data-setting-id="${item.id}"`) || allSource.includes(`"${item.id}"`),
      `设置项 ${item.id} 应在页面挂 data-setting-id 锚点`,
    );
  }
  // 字号在外观「高级」折叠区内：定位机制须自动展开所属区域再聚焦，不再靠文案猜测
  const modal = readSource("../src/components/SettingsModal.tsx");
  assert.match(modal, /data-setting-id/);
  assert.doesNotMatch(modal, /textContent\?\.includes\(anchor\)/);
  assert.match(modal, /aria-controls|details/);
  // 正常路径守卫：搜「字号」首结果仍是界面字号且带 ID
  const fontSize = searchSettingsItems("字号")[0];
  assert.equal(fontSize.tab, "appearance");
  assert.equal(fontSize.id, "ui-font-size");
});

test("复审P1-3 场景默认右栏：普通会话默认概览，用户配置与明确工具定位不被覆盖", () => {
  // 内置场景出厂默认（未主动配置）不覆盖概览落点
  assert.equal(
    resolveFirstVisitRightTab(null, { sceneDefaultTab: "diff", sceneDefaultConfigured: false }),
    "overview",
  );
  // 用户主动配置的场景默认面板保留
  assert.equal(
    resolveFirstVisitRightTab(null, { sceneDefaultTab: "browser", sceneDefaultConfigured: true }),
    "browser",
  );
  // 本会话已存选择优先于场景默认
  assert.equal(
    resolveFirstVisitRightTab("table", { sceneDefaultTab: "browser", sceneDefaultConfigured: true }),
    "table",
  );
  // 明确工具定位请求（本轮变更/表格）优先于首次概览与已存选择
  assert.equal(resolveFirstVisitRightTab(null, { explicitTab: "diff" }), "diff");
  assert.equal(resolveFirstVisitRightTab("overview", { explicitTab: "table" }), "table");
  // 正常路径守卫：无任何上下文仍是概览，已存选择仍恢复
  assert.equal(resolveFirstVisitRightTab(null), "overview");
  assert.equal(resolveFirstVisitRightTab("browser"), "browser");
  // 「主动配置」判定：自定义场景算配置；内置改过默认面板算配置；内置出厂值不算
  assert.equal(isUserConfiguredSceneDefault({ isBuiltin: false, defaultRightTab: "diff" }, undefined), true);
  assert.equal(isUserConfiguredSceneDefault({ isBuiltin: true, defaultRightTab: "browser" }, "diff"), true);
  assert.equal(isUserConfiguredSceneDefault({ isBuiltin: true, defaultRightTab: "diff" }, "diff"), false);
  assert.equal(isUserConfiguredSceneDefault(undefined, "diff"), false);
  // isBuiltin 未知（旧数据/部分字段）不默认成已配置
  assert.equal(isUserConfiguredSceneDefault({ defaultRightTab: "diff" }, "diff"), false);
  assert.equal(isUserConfiguredSceneDefault({ defaultRightTab: "browser" }, "diff"), true);
});

// ---- PR #10 复审 5 点回归（P2 两点） ----
import { restoreFocusAfterRender } from "../src/utils/keyboardLayers.ts";

test("复审P2-4 窄窗 Esc 关抽屉：解除 inert 后才恢复焦点到触发器", () => {
  const frames = [];
  const schedule = cb => frames.push(cb);
  let inert = true;
  let focused = 0;
  const trigger = {
    isConnected: true,
    closest: selector => (selector === "[inert]" && inert ? {} : null),
    focus: () => { focused += 1; },
  };
  restoreFocusAfterRender(() => trigger, schedule);
  // 同步阶段（inert 尚未解除）不得抢焦，否则焦点停留在已收起的抽屉按钮上
  assert.equal(focused, 0);
  frames.shift()();
  assert.equal(focused, 0, "inert 未解除时应等下一帧重试而非聚焦失败");
  inert = false;
  frames.shift()();
  assert.equal(focused, 1, "inert 解除后焦点恢复到触发器");
  // 正常路径守卫：目标不存在时不抛错、不无限重试
  const frames2 = [];
  restoreFocusAfterRender(() => null, cb => frames2.push(cb));
  for (let i = 0; i < 10 && frames2.length; i++) frames2.shift()();
  assert.equal(frames2.length, 0);
  // 接线守卫：App 抽屉 Esc 关闭走该恢复路径，不再同步 focus inert 中的按钮
  const app = readSource("../src/App.tsx");
  assert.match(app, /restoreFocusAfterRender/);
});

test("复审P2-5 顶部当前选中图标 tooltip 不被旧 active::after 规则吞掉", () => {
  const css = readSource("../src/styles/workbench-slim.css");
  assert.doesNotMatch(
    css,
    /\.titlebar-view-tab\.active::after\s*\{\s*display:\s*none/,
    "旧下划线抑制规则不得与 data-tooltip 共用 ::after 把选中图标 tooltip 一并隐藏",
  );
  assert.match(css, /\.titlebar \[data-tooltip\]:hover::after/);
  assert.match(css, /\.titlebar \[data-tooltip\]:focus-visible::after/);
  // 纯图标约束不变：选中标签仍是图标 + aria-label + data-tooltip，无常驻文字
  const titleBar = readSource("../src/components/TitleBar.tsx");
  assert.match(titleBar, /data-tooltip="对话"/);
  assert.match(titleBar, /aria-label="对话"/);
});

// ---- PR #10 复审收尾 P1：场景默认右栏冷启动（配置晚到） ----
import { resolveFirstVisitRightTabResolution } from "../src/utils/sessionWorkspaceState.ts";

test("复审收尾P1 配置晚到：加载中暂定概览不结算，就绪后落用户配置的评审", () => {
  // 冷启动：办公场景出厂默认表格、用户已改评审，但配置接口未返回时
  // 只能看到出厂值；此时不得误判「未配置」并结算为概览。
  const pending = resolveFirstVisitRightTabResolution(null, {
    scenesLoaded: false,
    sceneDefaultTab: "table",
    sceneDefaultConfigured: false,
  });
  assert.deepEqual(pending, { tab: "overview", settled: false });
  // 配置 500ms 后到达：办公默认已改为评审（主动配置）→ 落评审并结算
  const ready = resolveFirstVisitRightTabResolution(null, {
    scenesLoaded: true,
    sceneDefaultTab: "review",
    sceneDefaultConfigured: true,
  });
  assert.deepEqual(ready, { tab: "review", settled: true });
  // 正常路径守卫：配置就绪且为普通会话（出厂默认）仍落概览并结算
  assert.deepEqual(
    resolveFirstVisitRightTabResolution(null, {
      scenesLoaded: true,
      sceneDefaultTab: "table",
      sceneDefaultConfigured: false,
    }),
    { tab: "overview", settled: true },
  );
});

test("复审收尾P1 迟到配置不覆盖手动选择/已存选择/明确工具定位", () => {
  // 用户在配置到达前已手动选了变更：迟到配置不得把人跳走
  assert.deepEqual(
    resolveFirstVisitRightTabResolution(null, {
      scenesLoaded: true,
      manualTab: "diff",
      sceneDefaultTab: "review",
      sceneDefaultConfigured: true,
    }),
    { tab: "diff", settled: true },
  );
  // 已存选择在加载中即可结算，不等配置、也不被迟到配置覆盖
  assert.deepEqual(
    resolveFirstVisitRightTabResolution("browser", { scenesLoaded: false }),
    { tab: "browser", settled: true },
  );
  assert.deepEqual(
    resolveFirstVisitRightTabResolution("browser", {
      scenesLoaded: true,
      sceneDefaultTab: "review",
      sceneDefaultConfigured: true,
    }),
    { tab: "browser", settled: true },
  );
  // 明确工具定位优先于一切，加载中同样立即结算
  assert.deepEqual(
    resolveFirstVisitRightTabResolution("browser", {
      scenesLoaded: false,
      explicitTab: "table",
      sceneDefaultTab: "review",
      sceneDefaultConfigured: true,
    }),
    { tab: "table", settled: true },
  );
  // 接线守卫：workbench 暴露场景配置就绪信号，RightPanel 消费它再结算落点
  const workbench = readSource("../src/stores/workbench.tsx");
  assert.match(workbench, /scenesLoaded/);
  assert.match(workbench, /setScenesLoaded\(true\)/);
  const rightPanel = readSource("../src/components/RightPanel.tsx");
  assert.match(rightPanel, /scenesLoaded/);
  assert.match(rightPanel, /resolveFirstVisitRightTabResolution/);
});
