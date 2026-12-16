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
