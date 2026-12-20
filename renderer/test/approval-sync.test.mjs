import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalSnapshotCoordinator } from "../src/utils/approvalSync.ts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("旧详情快照不能覆盖建连期间到达的新审批", () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const detail = coordinator.beginSnapshot("session-a");

  // 详情请求发出后，SSE 或主进程先收到一条新审批。
  coordinator.markChanged();
  assert.equal(coordinator.accepts(detail, "session-a"), false);

  // SSE 建连后的权威补拉在事件之后开始，可以提交最新列表。
  const liveSync = coordinator.beginSnapshot("session-a");
  assert.equal(coordinator.accepts(liveSync, "session-a"), true);
});

test("同一修订只接受最后一次补拉，并拒绝切换会话后的迟到响应", () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const first = coordinator.beginSnapshot("session-a");
  const second = coordinator.beginSnapshot("session-a");
  assert.equal(coordinator.accepts(first, "session-a"), false);
  assert.equal(coordinator.accepts(second, "session-a"), true);
  assert.equal(coordinator.accepts(second, "session-b"), false);

  // 已处理审批会推进修订，等待中的旧查询不能再把卡片放回来。
  coordinator.markChanged();
  assert.equal(coordinator.accepts(second, "session-a"), false);
});

test("重连补拉被新审批作废时只合并重拉一次，A 和 B 最终都出现", async () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const staleA = deferred();
  const responses = [staleA.promise, Promise.resolve(["A", "B"])];
  let loads = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let visible = ["B"];
  const applied = [];
  const options = {
    sessionId: "session-a",
    activeSessionId: () => "session-a",
    load: async () => {
      const index = loads;
      loads += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await responses[index];
      } finally {
        inFlight -= 1;
      }
    },
    apply: snapshot => {
      visible = snapshot;
      applied.push(snapshot);
    }
  };

  const reconnect = coordinator.sync(options);
  assert.equal(loads, 1);

  // A 的补拉尚未返回，实时流先到 B。界面先显示 B，并让在途 A 快照过期。
  // 只推进事件修订，不再手动发起补拉也必须自动重查。
  coordinator.markChanged();
  coordinator.markChanged();
  assert.equal(loads, 1);

  staleA.resolve(["A"]);
  await reconnect;

  assert.equal(loads, 2);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(visible, ["A", "B"]);
  assert.deepEqual(applied, [["A", "B"]]);
});

test("同一会话并发补拉只保留一个在途请求，并把后续触发合并为一次重拉", async () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const first = deferred();
  const responses = [first.promise, Promise.resolve(["A"])];
  let loads = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const applied = [];
  const options = {
    sessionId: "session-a",
    activeSessionId: () => "session-a",
    load: async () => {
      const index = loads;
      loads += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        return await responses[index];
      } finally {
        inFlight -= 1;
      }
    },
    apply: snapshot => applied.push(snapshot)
  };

  const firstCall = coordinator.sync(options);
  const focusCall = coordinator.sync(options);
  const activityCall = coordinator.sync(options);
  assert.equal(loads, 1);

  first.resolve(["B"]);
  await Promise.all([firstCall, focusCall, activityCall]);

  assert.equal(loads, 2);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(applied, [["B"], ["A"]]);
});

test("已解决的审批卡片不会因旧快照迟到而复活", async () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const stale = deferred();
  const responses = [stale.promise, Promise.resolve(["A"])];
  let loads = 0;
  let visible = ["A", "B"];
  const applied = [];
  const options = {
    sessionId: "session-a",
    activeSessionId: () => "session-a",
    load: async () => {
      const index = loads;
      loads += 1;
      return await responses[index];
    },
    apply: snapshot => {
      visible = snapshot;
      applied.push(snapshot);
    }
  };

  const pending = coordinator.sync(options);
  assert.equal(loads, 1);

  // 补拉期间 B 已解决，界面和事件修订先收敛到只剩 A。
  visible = ["A"];
  coordinator.markChanged();
  stale.resolve(["A", "B"]);
  await pending;

  assert.equal(loads, 2);
  assert.deepEqual(visible, ["A"]);
  assert.deepEqual(applied, [["A"]]);
});

test("首次补拉网络失败且已有刷新排队时继续补拉一次", async () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const first = deferred();
  const second = deferred();
  let loads = 0;
  let visible = ["B"];
  const applied = [];
  const options = {
    sessionId: "session-a",
    activeSessionId: () => "session-a",
    load: async () => {
      const current = loads;
      loads += 1;
      return current === 0 ? first.promise : second.promise;
    },
    apply: snapshot => {
      visible = snapshot;
      applied.push(snapshot);
    }
  };

  const reconnect = coordinator.sync(options);
  const queuedRefresh = coordinator.sync(options);
  first.reject(new Error("network offline"));
  await new Promise(resolve => setTimeout(resolve, 0));

  assert.equal(loads, 2);
  second.resolve(["A", "B"]);
  await Promise.all([reconnect, queuedRefresh]);
  assert.deepEqual(visible, ["A", "B"]);
  assert.deepEqual(applied, [["A", "B"]]);
});

test("排队后的补拉继续失败时停止，下一次外部触发仍可恢复", async () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const first = deferred();
  const second = deferred();
  const third = deferred();
  let loads = 0;
  let visible = ["B"];
  const applied = [];
  const options = {
    sessionId: "session-a",
    activeSessionId: () => "session-a",
    load: async () => {
      const current = loads;
      loads += 1;
      if (current === 0) return first.promise;
      if (current === 1) return second.promise;
      return third.promise;
    },
    apply: snapshot => {
      visible = snapshot;
      applied.push(snapshot);
    }
  };

  const reconnect = coordinator.sync(options);
  const queuedRefresh = coordinator.sync(options);
  first.reject(new Error("network offline"));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(loads, 2);

  // 第二次补拉仍在途时又来了触发，但连续失败后不能自动无限重试。
  const queuedAgain = coordinator.sync(options);
  second.reject(new Error("still offline"));
  await Promise.all([reconnect, queuedRefresh, queuedAgain]);
  assert.equal(loads, 2);
  assert.deepEqual(applied, []);
  assert.deepEqual(visible, ["B"]);

  // 下一次重新聚焦或重连发起新的补拉，可以恢复正常。
  const focusRetry = coordinator.sync(options);
  third.resolve(["A", "B"]);
  await focusRetry;
  assert.equal(loads, 3);
  assert.deepEqual(visible, ["A", "B"]);
  assert.deepEqual(applied, [["A", "B"]]);
});

test("先失败 → 新请求成功 → 旧请求及慢面板最后收尾，不能把 ready 改回 error", async () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const slowPanel = deferred();
  const staleFailure = deferred();
  const freshSuccess = deferred();

  // 详情加载发起请求 1
  const detailTicket = coordinator.beginLoad("session-a", { forceLoading: true });
  assert.equal(coordinator.getLoadState("session-a"), "loading");

  // 模拟：请求 1 先失败但延后收尾，同时并发发起新请求 2 并率先成功变为 ready
  const detailOutcomePromise = (async () => {
    await staleFailure.promise;
    return {
      applied: false,
      stale: !coordinator.canMarkError("session-a", "session-a", detailTicket.request),
      request: detailTicket.request
    };
  })();

  const freshTicket = coordinator.beginLoad("session-a");
  freshSuccess.resolve(["A"]);
  await freshSuccess.promise;
  coordinator.markLoadReady("session-a", freshTicket.request);
  assert.equal(coordinator.getLoadState("session-a"), "ready");

  // 请求 1 最后失败收尾，且慢面板最后完成：不得把 ready 倒退为 error
  staleFailure.resolve();
  slowPanel.resolve();
  const [detailOutcome] = await Promise.all([detailOutcomePromise, slowPanel.promise]);
  assert.equal(detailOutcome.stale, true);
  assert.equal(coordinator.canMarkError("session-a", "session-a", detailOutcome.request), false);
  assert.equal(coordinator.markLoadError("session-a", "session-a", detailOutcome.request), false);
  assert.equal(coordinator.getLoadState("session-a"), "ready");
});

test("无更新成功时失败进入 error，手动重新检查推进代次并可恢复 ready", () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const first = coordinator.beginLoad("session-a", { forceLoading: true });
  assert.equal(coordinator.markLoadError("session-a", "session-a", first.request), true);
  assert.equal(coordinator.getLoadState("session-a"), "error");

  // 手动“重新检查”推进代次进入 loading，成功后恢复 ready
  const recheck = coordinator.beginLoad("session-a", { forceLoading: true });
  assert.ok(recheck.request > first.request);
  assert.equal(coordinator.getLoadState("session-a"), "loading");
  coordinator.markLoadReady("session-a", recheck.request);
  assert.equal(coordinator.getLoadState("session-a"), "ready");

  // 旧的 first 请求哪怕此刻再来尝试标错也被拒绝
  assert.equal(coordinator.markLoadError("session-a", "session-a", first.request), false);
  assert.equal(coordinator.getLoadState("session-a"), "ready");
});

test("第二次审批查询途中触发窗口焦点回调后再失败，仅最新代次拿到 stale=false 接管有界重试", async () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const first = deferred();
  const second = deferred();
  let loads = 0;
  const options = {
    sessionId: "session-a",
    activeSessionId: () => "session-a",
    load: async () => {
      const idx = loads;
      loads += 1;
      return idx === 0 ? first.promise : second.promise;
    },
    apply: () => {}
  };

  // 第 1 次查询失败前先排入一个合并刷新，使 flight 用尽内部一次重试并进入第 2 次查询。
  const initialCall = coordinator.syncWithOutcome(options);
  const retryTrigger = coordinator.syncWithOutcome(options);
  first.reject(new Error("transient-1"));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(loads, 2);

  // 第 2 次查询途中触发窗口焦点回调，加入同一在途 flight 后第 2 次也失败。
  const focusCall = coordinator.syncWithOutcome(options);
  second.reject(new Error("transient-2"));
  const [initialOutcome, retryOutcome, focusOutcome] = await Promise.all([initialCall, retryTrigger, focusCall]);

  assert.equal(loads, 2);
  assert.equal(initialOutcome.applied, false);
  assert.equal(retryOutcome.applied, false);
  assert.equal(focusOutcome.applied, false);
  // 旧调用方全部标为过期，唯有最新焦点代次接管后续有界重试或收敛为 error。
  assert.equal(initialOutcome.stale, true);
  assert.equal(retryOutcome.stale, true);
  assert.equal(focusOutcome.stale, false);
  assert.equal(coordinator.markLoadError("session-a", "session-a", focusOutcome.request), true);
  assert.equal(coordinator.getLoadState("session-a"), "error");
});

test("审批已 ready 后，窗口焦点静默刷新失败不会把 ready 倒退回 error", async () => {
  const coordinator = new ApprovalSnapshotCoordinator();
  const applied = [];
  const ok = await coordinator.syncWithOutcome({
    sessionId: "session-a",
    activeSessionId: () => "session-a",
    load: async () => ["A"],
    apply: snapshot => applied.push(snapshot)
  });
  assert.equal(ok.applied, true);
  assert.equal(coordinator.getLoadState("session-a"), "ready");

  const focusFailed = await coordinator.syncWithOutcome({
    sessionId: "session-a",
    activeSessionId: () => "session-a",
    load: async () => {
      throw new Error("offline");
    },
    apply: () => {}
  });
  assert.equal(focusFailed.applied, false);
  assert.equal(focusFailed.stale, true);
  assert.equal(coordinator.markLoadError("session-a", "session-a", focusFailed.request), false);
  assert.equal(coordinator.getLoadState("session-a"), "ready");
});
