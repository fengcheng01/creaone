import assert from "node:assert/strict";
import test from "node:test";
import { needsPanelDrawer, sessionOverviewStatus } from "../src/utils/sessionOverview.ts";

test("概览优先展示当前需要用户处理的状态", () => {
  const state = { handoff: true, recoveryCount: 0, synced: true, approvals: 0, paused: true, running: false };
  assert.equal(sessionOverviewStatus(state), "待接管");
  Object.assign(state, { synced: false, approvals: 1, running: true });
  assert.equal(sessionOverviewStatus(state), "待接管");
  state.handoff = false;
  assert.match(sessionOverviewStatus(state), /^待核对/);
  state.synced = true;
  state.recoveryCount = 1;
  assert.equal(sessionOverviewStatus(state), "待核对");
  state.recoveryCount = 0;
  assert.equal(sessionOverviewStatus(state), "待审批");
  state.approvals = 0;
  assert.equal(sessionOverviewStatus(state), "队列已暂停");
  state.paused = false;
  assert.equal(sessionOverviewStatus(state), "运行中");
  state.running = false;
  assert.equal(sessionOverviewStatus(state), "空闲");
});

test("桌面最小窗口和断点均使用抽屉", () => {
  assert.equal(needsPanelDrawer(840), true);
  assert.equal(needsPanelDrawer(960), true);
  assert.equal(needsPanelDrawer(961), false);
});
