import assert from "node:assert/strict";
import test from "node:test";
import { resolveActivityPagination } from "../src/utils/activityPagination.ts";

const deferred = { totalSteps: 80, failedSteps: 0, totalEvents: 160 };

test("活动分页初始使用历史摘要估算剩余数量", () => {
  assert.deepEqual(resolveActivityPagination(deferred, 0, null, false, 0), {
    total: 160, remaining: 160, canLoadMore: true, steps: 80
  });
});

test("历史摘要少算最后一步时仍以服务端 total/hasMore 继续加载", () => {
  const first = resolveActivityPagination(deferred, 80, 162, true, 40);
  assert.deepEqual(first, { total: 162, remaining: 82, canLoadMore: true, steps: 80 });
  const last = resolveActivityPagination(deferred, 162, 162, false, 81);
  assert.deepEqual(last, { total: 162, remaining: 0, canLoadMore: false, steps: 81 });
});

test("服务端 total 覆盖旧摘要且 hasMore 决定终止，不以首次统计截断", () => {
  const page = resolveActivityPagination(
    { totalSteps: 80, failedSteps: 2, totalEvents: 160 }, 160, 162, false, 80
  );
  assert.deepEqual(page, { total: 162, remaining: 2, canLoadMore: false, steps: 80 });
  const more = resolveActivityPagination(deferred, 80, 162, true, 80);
  assert.equal(more.canLoadMore, true);
  assert.equal(more.remaining, 82);
});
