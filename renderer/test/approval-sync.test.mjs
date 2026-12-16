import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalSnapshotCoordinator } from "../src/utils/approvalSync.ts";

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
