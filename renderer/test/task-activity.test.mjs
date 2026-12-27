import assert from "node:assert/strict";
import test from "node:test";
import {
  TASK_HISTORY_PAGE_SIZE, isTaskHistoryRange, summarizeTaskHistory, taskHistoryRangeMs, taskHistoryTrend,
  taskHistoryTrendLayout
} from "../../common/task-history.ts";
import {
  DISMISSED_TASK_ATTENTION_KEY,
  DISMISSED_TASK_ATTENTION_LIMIT,
  TASK_ACTIVITY_FALLBACK_POLL_MS,
  TASK_ACTIVITY_POLL_MS,
  appendTaskHistoryPage,
  canDismissTaskAttention,
  classifyTaskHistoryError,
  dismissTaskAttention,
  filterTaskActivities,
  filterTaskByStatus,
  isAbortError,
  isTaskAttentionDismissed,
  needsTaskAttention,
  pruneDismissedTaskAttention,
  readDismissedTaskAttention,
  restoreTaskAttention,
  taskActionLabel,
  filterTaskHistory,
  filterTaskHistoryRecords,
  queueActionMeta,
  queueActivityPatch,
  queueActivitySummary,
  reconcileTaskHistory,
  summarizeActivity,
  taskHistoryCsv,
  taskHistoryExportName,
  taskHistoryFilterCountState,
  taskHistoryMatchesFilters,
  taskActivityPollInterval,
  writeDismissedTaskAttention
} from "../src/utils/taskActivity.ts";
import { TASK_HISTORY_TIMEOUT_MS, apiClient } from "../src/api/client.ts";
import { readFileSync } from "node:fs";

test("需处理按会话定位，审批优先于核对，不将手动暂停算作异常", () => {
  const rows = [
    {status: "pending", recoveryCount: 2}, {status: "completed", recoveryCount: 1},
    {status: "failed"}, {status: "interrupted"}, {status: "paused"}, {status: "running"},
    {status: "cancelled"}, {status: "completed", recoveryCount: 0}
  ];
  assert.deepEqual(rows.filter(taskActionLabel).map(taskActionLabel), ["去确认", "去核对", "查看原因", "查看中断"]);
});

const usage = { elapsedMs: 5000, inputTokens: 10, outputTokens: 15, calls: 2, partialCalls: 0, tokenLimit: 100, timeLimitMs: 0 };

test("任务中心按有记录的会话累计用量，只统计完成任务的耗时中位数", () => {
  const rows = [
    { status: "completed", usage },
    { status: "completed" },
    { status: "completed", usage: { ...usage, elapsedMs: 1000 } },
    { status: "running", usage: { ...usage, partialCalls: 1 } },
    { status: "failed", usage }
  ];
  assert.deepEqual(summarizeActivity(rows), { measured: 4, calls: 8, tokens: 100, partial: true, median: 3000, completed: 2 });
  assert.equal(summarizeActivity(rows.slice(3)).median, null);
  assert.equal(summarizeActivity(rows.slice(0, 1)).median, 5000);
  assert.equal(summarizeActivity([]).measured, 0);
});

test("任务历史汇总排除取消样本的成功率并只统计已完成耗时", () => {
  const row = (status, elapsedMs, partialCalls = 0) => ({
    status, updatedAt: "2026-12-15T10:00:00.000Z",
    usage: { ...usage, elapsedMs, partialCalls }
  });
  const summary = summarizeTaskHistory([
    row("completed", 5000),
    row("completed", 1000, 1),
    row("failed", 7000),
    row("interrupted", 3000),
    row("cancelled", 9000),
    { status: "completed", updatedAt: "2026-12-15T10:00:00.000Z" }
  ]);
  assert.deepEqual(summary, {
    total: 6, completed: 3, failed: 1, interrupted: 1, cancelled: 1,
    successRate: 60, measured: 5, calls: 10, tokens: 125,
    partial: true, medianMs: 3000
  });
  assert.equal(summarizeTaskHistory([]).successRate, null);
  assert.equal(summarizeTaskHistory([row("cancelled", 1)]).successRate, null);
});

test("任务历史趋势按范围分桶，范围外样本不会进入图表", () => {
  const hour = 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 15, 12);
  const record = (status, hoursAgo, elapsedMs = 0, tokens = 0) => ({
    status,
    updatedAt: new Date(now - hoursAgo * hour).toISOString(),
    usage: {
      elapsedMs, calls: 1, inputTokens: tokens, outputTokens: 0,
      partialCalls: 0, tokenLimit: 0, timeLimitMs: 0
    }
  });
  const rows = [
    record("completed", 10, 5000, 20),
    record("completed", 2, 1000, 30),
    record("failed", 3, 2000, 40),
    record("cancelled", 5, 3000),
    record("completed", 48, 9000, 50),
    record("completed", 200, 500, 10)
  ];
  const day = taskHistoryTrend(rows, "24h", now);
  assert.equal(day.length, 6);
  assert.deepEqual(day.map(point => ({
    key: point.key, label: point.label, startAt: point.startAt, endAt: point.endAt
  })), taskHistoryTrendLayout("24h", now).buckets.map(({ key, label, startAt, endAt }) => ({
    key, label, startAt, endAt
  })));
  assert.deepEqual(day.map(point => point.taskCount), [0, 0, 0, 1, 1, 2]);
  assert.equal(day[3].successRate, 100);
  assert.equal(day[3].medianMs, 5000);
  assert.equal(day[4].successRate, null);
  assert.equal(day[4].cancelled, 1);
  assert.equal(day[5].successRate, 50);
  assert.equal(day[5].medianMs, 1000);
  assert.equal(day[5].cancelled, 0);
  assert.equal(taskHistoryTrend(rows, "7d", now).reduce((sum, point) => sum + point.taskCount, 0), 5);
  assert.equal(taskHistoryTrend(rows, "7d", now).length, 7);
  assert.equal(taskHistoryTrend(rows, "30d", now).reduce((sum, point) => sum + point.taskCount, 0), 6);
  assert.equal(taskHistoryTrend(rows, "30d", now).length, 10);
  assert.equal(taskHistoryRangeMs["30d"], 30 * 24 * hour);
  assert.equal(isTaskHistoryRange("24h"), true);
  assert.equal(isTaskHistoryRange("90d"), false);
});

test("任务中心打开时实时刷新，关闭面板后桌面端的事件通道替代轮询", () => {
  assert.equal(taskActivityPollInterval(true, true), TASK_ACTIVITY_POLL_MS);
  assert.equal(taskActivityPollInterval(true, false), TASK_ACTIVITY_POLL_MS);
  assert.equal(taskActivityPollInterval(false, true), null);
  assert.equal(taskActivityPollInterval(false, false), TASK_ACTIVITY_FALLBACK_POLL_MS);
});

test("任务中心显示后台队列组成、暂停原因和未开始时的当前占用", () => {
  const base = {
    sessionId: "s1", status: "paused", updatedAt: "2026-12-15T10:00:00.000Z",
    recoveryCount: 0, approvalIds: [], activeWorkers: 0, queueRevision: 4
  };
  const paused = {
    ...base, queueCount: 3, queueWorkflowCount: 2, queuePaused: true, queuePausedReason: "编排已停止"
  };
  assert.deepEqual(queueActivitySummary(paused), {
    label: "3 条已暂停", composition: "2 个编排 · 1 条消息", reason: "编排已停止"
  });
  assert.equal(queueActivitySummary({ ...base, queueCount: 0 }), null);
  const waiting = {
    ...base, status: "running", queueCount: 2, queueWorkflowCount: 1, queuePaused: false
  };
  assert.deepEqual(queueActivitySummary(waiting), {
    label: "2 条待发送", composition: "1 个编排 · 1 条消息", reason: "等待当前轮结束后开始"
  });
  assert.equal(queueActivitySummary({
    ...waiting, approvalIds: ["a1"], status: "pending"
  }).reason, "等待处理 1 项审批后开始");
  assert.equal(queueActivitySummary({
    ...waiting, workflowStatus: "implementing", activeWorkers: 2
  }).reason, "等待当前编排的 2 个协同任务结束");
  assert.equal(queueActivitySummary({
    ...waiting, workflowStatus: "reviewing"
  }).reason, "等待当前编排结束后开始");
  assert.equal(queueActivitySummary({
    ...waiting, activeWorkers: 1
  }).reason, "等待 1 个协同任务结束");
  assert.equal(queueActivitySummary({
    ...waiting, status: "interrupted", recoveryCount: 2
  }).reason, "等待核对当前写入后开始");
  assert.deepEqual(queueActionMeta(paused), {
    op: "resume", label: "继续队列", disabled: false, title: "编排已停止"
  });
  assert.equal(queueActionMeta({ ...paused, status: "pending", approvalIds: ["a1"] }).disabled, true);
  assert.equal(queueActionMeta(paused, true).disabled, true);
  const missed = { ...paused, queuePausedReason: "本轮补充未送达，请转为排队或撤回" };
  assert.equal(queueActionMeta(missed).disabled, true);
  assert.equal(queueActionMeta(missed).title, "请先在会话中转为排队或撤回");
  assert.deepEqual(queueActionMeta({
    ...base, status: "running", queueCount: 1, queueWorkflowCount: 0, queuePaused: false
  }), {
    op: "pause", label: "暂停队列", disabled: false, title: "暂停该会话的后续待发项"
  });
  assert.equal(queueActionMeta({ ...base, queueCount: 0 }), null);
});

test("队列操作结果可直接同步任务中心的队列数量、修订号和暂停原因", () => {
  const workflow = { id: "w1", kind: "workflow", workflow: { prompt: "实现登录页" } };
  const message = { id: "m1", kind: "message", input: { content: "补充测试" } };
  assert.deepEqual(queueActivityPatch({
    sessionId: "s1", revision: 7, paused: "已手动暂停", items: [workflow, message]
  }), {
    queueCount: 2,
    queueRevision: 7,
    queuePaused: true,
    queuePausedReason: "已手动暂停",
    queueWorkflowCount: 1
  });
  assert.deepEqual(queueActivityPatch({
    sessionId: "s1", revision: 8, paused: null, items: [message]
  }), {
    queueCount: 1,
    queueRevision: 8,
    queuePaused: false,
    queuePausedReason: undefined,
    queueWorkflowCount: 0
  });
});

test("最近任务搜索匹配会话、工作区、异常与编排，并支持归一化和多关键词", () => {
  const rows = [
    {
      sessionId: "s1", status: "failed", issue: "timeout", workflowId: "wf-login",
      session: { title: "修复 Java 8 兼容", workspaceName: "CreaOne" }
    },
    {
      sessionId: "s2", status: "paused", workflowId: "wf-token", queuePausedReason: "需要审批",
      session: { title: "刷新登录令牌", workspaceName: "个人空间" }
    }
  ];
  const ids = query => filterTaskActivities(query, rows).map(row => row.sessionId);
  assert.equal(filterTaskActivities("", rows), rows);
  assert.deepEqual(ids("ＣＲＥＡＯＮＥ java"), ["s1"]);
  assert.deepEqual(ids("请求超时"), ["s1"]);
  assert.deepEqual(ids("wf-token"), ["s2"]);
  assert.deepEqual(ids("审批 令牌"), ["s2"]);
  assert.deepEqual(ids("creaone 令牌"), []);
});

test("历史任务搜索额外匹配需求摘要和异常分类", () => {
  const rows = [
    {
      id: "r1", sessionTitle: "旧会话", workspaceName: "CreaOne", promptExcerpt: "必须使用 Java 8 重构",
      workflowId: "wf-old", issue: "context"
    },
    {
      id: "r2", sessionTitle: "登录排查", workspaceName: "个人空间", promptExcerpt: "检查 token 刷新",
      issue: "network"
    }
  ];
  const ids = query => filterTaskHistory(query, rows).map(row => row.id);
  assert.equal(filterTaskHistory("", rows), rows);
  assert.deepEqual(ids("java 重构"), ["r1"]);
  assert.deepEqual(ids("上下文限制"), ["r1"]);
  assert.deepEqual(ids("网络 token"), ["r2"]);
  assert.deepEqual(ids("不存在"), []);
});

const historyNow = Date.parse("2026-12-16T12:00:00.000Z");
const historyRow = (id, offset) => ({
  id,
  sessionId: "s1",
  sessionTitle: "历史任务",
  workspaceName: "CreaOne",
  promptExcerpt: id,
  turnId: id,
  status: "completed",
  updatedAt: new Date(historyNow - offset * 1000).toISOString()
});
const historyPage = (records, extra = {}) => {
  const counts = { all: records.length, completed: 0, failed: 0, interrupted: 0, cancelled: 0 };
  for (const record of records) {
    if (record.status in counts) counts[record.status]++;
  }
  const range = extra.range ?? "7d";
  const generatedAt = extra.generatedAt ?? new Date(historyNow).toISOString();
  const generatedMs = Date.parse(generatedAt);
  return {
    range,
    from: extra.from ?? new Date(generatedMs - taskHistoryRangeMs[range]).toISOString(),
    generatedAt,
    query: "",
    status: "all",
    issue: "all",
    counts,
    summary: summarizeTaskHistory(records),
    trend: taskHistoryTrend(records, range, generatedMs),
    truncated: false,
    records,
    ...extra
  };
};

test("任务历史追加更早一页时去重并保留当前统计时间锚点", () => {
  const currentRecords = Array.from({ length: TASK_HISTORY_PAGE_SIZE }, (_, index) => historyRow("r" + index, index));
  const current = historyPage(currentRecords, {
    generatedAt: "2026-12-16T12:05:00.000Z",
    truncated: true,
    nextBefore: "cursor-1"
  });
  const olderRecords = Array.from({ length: 5 }, (_, index) => historyRow("r" + (index + 200), index + 200));
  const next = appendTaskHistoryPage(current, historyPage([...olderRecords, currentRecords.at(-1)], {
    generatedAt: "2026-12-16T11:00:00.000Z",
    counts: current.counts,
    truncated: false
  }));
  assert.equal(next.records.length, 205);
  assert.equal(new Set(next.records.map(row => row.id)).size, 205);
  assert.equal(next.records.at(-1).id, "r204");
  assert.equal(next.generatedAt, "2026-12-16T12:05:00.000Z");
  assert.equal(next.truncated, false);
  assert.equal(next.nextBefore, undefined);
  assert.deepEqual(next.counts, current.counts);

  const failedPage = historyPage([historyRow("r-failed", 0)], {
    status: "failed",
    query: "Maven",
    counts: { all: 1, completed: 0, failed: 1, interrupted: 0, cancelled: 0 }
  });
  assert.equal(appendTaskHistoryPage(current, failedPage), failedPage);
  const networkPage = historyPage([historyRow("r-network", 0)], { issue: "network" });
  assert.equal(appendTaskHistoryPage(current, networkPage), networkPage);
});

test("历史分页追加沿用当前统计快照，刷新合并采用最新完整统计", () => {
  const currentRecords = Array.from({ length: TASK_HISTORY_PAGE_SIZE }, (_, index) => historyRow("r" + index, index));
  const currentSummary = {
    total: 205, completed: 204, failed: 1, interrupted: 0, cancelled: 0,
    successRate: 204 / 205 * 100, measured: 205, calls: 410, tokens: 12345,
    partial: false, medianMs: 4200
  };
  const currentTrend = taskHistoryTrend(currentRecords, "7d", historyNow);
  const current = historyPage(currentRecords, {
    truncated: true, nextBefore: "older-cursor", summary: currentSummary, trend: currentTrend
  });
  const olderSummary = { ...currentSummary, total: 5, calls: 2, tokens: 30 };
  const olderTrend = taskHistoryTrend(currentRecords.slice(0, 5), "7d", historyNow);
  const older = historyPage(
    Array.from({ length: 5 }, (_, index) => historyRow("r" + (index + 200), index + 200)),
    { counts: current.counts, summary: olderSummary, trend: olderTrend, truncated: false }
  );
  const appended = appendTaskHistoryPage(current, older);
  assert.equal(appended.records.length, 205);
  assert.deepEqual(appended.summary, currentSummary);
  assert.deepEqual(appended.trend, currentTrend);

  const newestSummary = { ...currentSummary, total: 207, calls: 414, tokens: 12405 };
  const freshRecords = [
    ...Array.from({ length: 2 }, (_, index) => historyRow("new-" + index, -2 + index)),
    ...currentRecords.slice(0, 198)
  ];
  const newest = historyPage(freshRecords, {
    truncated: true, nextBefore: "fresh-cursor", summary: newestSummary,
    trend: taskHistoryTrend(currentRecords.slice(0, 198), "7d", historyNow),
    generatedAt: "2026-12-16T12:06:00.000Z"
  });
  const merged = reconcileTaskHistory(appended, newest);
  assert.equal(merged.records.length, 207);
  assert.deepEqual(merged.summary, newestSummary);
  assert.deepEqual(merged.trend, newest.trend);
});

test("后台刷新合并新任务，不丢已加载旧页；首屏完全换一批时回到最新页", () => {
  const currentRecords = Array.from({ length: 205 }, (_, index) => historyRow("r" + index, index));
  const current = historyPage(currentRecords, { truncated: true, nextBefore: "older-cursor" });
  const freshRecords = [
    ...Array.from({ length: 5 }, (_, index) => historyRow("new-" + index, -5 + index)),
    ...currentRecords.slice(0, 195)
  ];
  const newest = historyPage(freshRecords, {
    counts: { all: 250, completed: 250, failed: 0, interrupted: 0, cancelled: 0 },
    summary: { ...summarizeTaskHistory(currentRecords), total: 250, completed: 250 },
    truncated: true,
    nextBefore: "fresh-cursor",
    generatedAt: "2026-12-16T12:06:00.000Z"
  });
  const merged = reconcileTaskHistory(current, newest);
  assert.equal(merged.records.length, 210);
  assert.equal(new Set(merged.records.map(row => row.id)).size, 210);
  assert.equal(merged.records[0].id, "new-0");
  assert.equal(merged.generatedAt, "2026-12-16T12:06:00.000Z");
  assert.equal(merged.truncated, true);
  assert.equal(merged.nextBefore, "older-cursor");
  assert.deepEqual(merged.counts, newest.counts);

  const shifted = historyPage(
    Array.from({ length: TASK_HISTORY_PAGE_SIZE }, (_, index) => historyRow("q" + index, index)),
    {
      counts: { all: 250, completed: 250, failed: 0, interrupted: 0, cancelled: 0 },
      summary: { ...summarizeTaskHistory(currentRecords), total: 250, completed: 250 },
      truncated: true,
      nextBefore: "shifted-cursor"
    }
  );
  assert.equal(reconcileTaskHistory(current, shifted), shifted);
});

test("已加载当前筛选全部 202 条后，后台刷新不会重新显示加载更早任务", () => {
  const allRecords = Array.from({ length: 202 }, (_, index) => historyRow("r" + index, index));
  const counts = { all: 202, completed: 202, failed: 0, interrupted: 0, cancelled: 0 };
  const summary = summarizeTaskHistory(allRecords);
  const trend = taskHistoryTrend(allRecords, "7d", historyNow);
  const first = historyPage(allRecords.slice(0, TASK_HISTORY_PAGE_SIZE), {
    counts, summary, trend, truncated: true, nextBefore: "page-2"
  });
  const complete = appendTaskHistoryPage(first, historyPage(allRecords.slice(TASK_HISTORY_PAGE_SIZE), {
    counts, summary, trend, truncated: false, nextBefore: undefined
  }));
  assert.equal(complete.records.length, 202);
  assert.equal(complete.truncated, false);
  assert.equal(complete.nextBefore, undefined);

  const newest = historyPage(allRecords.slice(0, TASK_HISTORY_PAGE_SIZE), {
    counts,
    summary,
    trend,
    truncated: true,
    nextBefore: "fresh-page-2",
    generatedAt: "2026-12-16T12:06:00.000Z"
  });
  const merged = reconcileTaskHistory(complete, newest);
  assert.equal(merged.records.length, 202);
  assert.equal(new Set(merged.records.map(row => row.id)).size, 202);
  assert.equal(merged.truncated, false);
  assert.equal(merged.nextBefore, undefined);
  assert.deepEqual(merged.summary, summary);
  assert.deepEqual(merged.trend, trend);

  const refreshedAgain = reconcileTaskHistory(merged, newest);
  assert.equal(refreshedAgain.records.length, 202);
  assert.equal(refreshedAgain.truncated, false);
  assert.equal(refreshedAgain.nextBefore, undefined);
});

test("完整刷新直接替换旧页，已删除和超出范围的缓存任务不会进入 CSV", () => {
  const keep = Array.from({ length: TASK_HISTORY_PAGE_SIZE }, (_, index) => historyRow("keep-" + index, index));
  const stale = [
    { ...historyRow("deleted", 300), sessionId: "deleted-session", sessionTitle: "已删除会话", promptExcerpt: "stale-deleted" },
    { ...historyRow("expired", 0), updatedAt: new Date(historyNow - 24 * 60 * 60 * 1000 + 30000).toISOString(),
      promptExcerpt: "stale-expired" }
  ];
  const current = historyPage([...keep, ...stale], {
    range: "24h", truncated: false, nextBefore: undefined
  });
  const refreshedAt = historyNow + 60000;
  const newest = historyPage(keep, {
    range: "24h",
    from: new Date(refreshedAt - 24 * 60 * 60 * 1000).toISOString(),
    generatedAt: new Date(refreshedAt).toISOString(),
    truncated: false
  });

  const reconciled = reconcileTaskHistory(current, newest, new Set(["s1"]));
  assert.equal(reconciled, newest);
  assert.equal(reconciled.records.length, 200);
  assert.equal(reconciled.records.some(row => row.id === "deleted" || row.id === "expired"), false);
  const csv = taskHistoryCsv(reconciled.records);
  assert.equal(csv.trimEnd().split("\r\n").length, 201);
  assert.equal(csv.includes("stale-deleted"), false);
  assert.equal(csv.includes("stale-expired"), false);
});

test("仍需分页时刷新与追加都会过滤时间边界和已删除会话", () => {
  const currentRows = Array.from({ length: 205 }, (_, index) => historyRow("r" + index, index));
  const deleted = {
    ...historyRow("deleted", 300), sessionId: "deleted-session",
    sessionTitle: "已删除会话", promptExcerpt: "deleted-cache"
  };
  const expired = {
    ...historyRow("expired", 0),
    updatedAt: new Date(historyNow - 24 * 60 * 60 * 1000 + 30000).toISOString(),
    promptExcerpt: "expired-cache"
  };
  const current = historyPage([...currentRows, deleted, expired], {
    range: "24h",
    from: new Date(historyNow - 24 * 60 * 60 * 1000).toISOString(),
    truncated: true,
    nextBefore: "older-cursor"
  });
  const refreshedAt = historyNow + 60000;
  const newestRecords = [
    ...Array.from({ length: 5 }, (_, index) => historyRow("new-" + index, -5 + index)),
    ...currentRows.slice(0, 195)
  ];
  const newest = historyPage(newestRecords, {
    range: "24h",
    from: new Date(refreshedAt - 24 * 60 * 60 * 1000).toISOString(),
    generatedAt: new Date(refreshedAt).toISOString(),
    truncated: true,
    nextBefore: "fresh-cursor"
  });

  const merged = reconcileTaskHistory(current, newest, new Set(["s1"]));
  assert.equal(merged.records.length, 210);
  assert.equal(merged.records.some(row => row.id === "deleted" || row.id === "expired"), false);
  assert.equal(merged.records.filter(row => row.id.startsWith("r")).length, 205);

  const appendCurrent = historyPage([...currentRows, deleted, expired], {
    range: "24h",
    from: newest.from,
    generatedAt: newest.generatedAt,
    truncated: true,
    nextBefore: "append-cursor"
  });
  const nextPage = historyPage([
    ...Array.from({ length: 5 }, (_, index) => historyRow("r" + (index + 205), index + 205)),
    deleted,
    expired
  ], {
    range: "24h", truncated: false, from: appendCurrent.from, generatedAt: appendCurrent.generatedAt,
    counts: { ...appendCurrent.counts, all: 210, completed: 210 }
  });
  const appended = appendTaskHistoryPage(appendCurrent, nextPage, new Set(["s1"]));
  assert.equal(appended.records.length, 210);
  assert.equal(appended.records.some(row => row.id === "deleted" || row.id === "expired"), false);
  assert.deepEqual(filterTaskHistoryRecords(appended.records, appended.from, appended.generatedAt, new Set(["s1"])),
    appended.records);
});

test("搜索框可按当前状态筛选取数，状态标签仍各自统计搜索命中", () => {
  const rows = [
    { status: "completed", promptExcerpt: "Maven 构建完成" },
    { status: "completed", promptExcerpt: "Maven 编译完成" },
    { status: "failed", promptExcerpt: "网络请求失败" }
  ];
  const searched = filterTaskHistory("Maven", rows);
  assert.equal(searched.length, 2);
  assert.equal(filterTaskByStatus(searched, "all").length, 2);
  assert.equal(filterTaskByStatus(searched, "completed").length, 2);
  assert.equal(filterTaskByStatus(searched, "failed").length, 0);
});

test("历史任务导出保留用量并防护电子表格公式注入", () => {
  const rows = [
    {
      ...historyRow("r1", 0),
      promptExcerpt: '=HYPERLINK("https://example.invalid","打开")',
      sessionTitle: '  +cmd|" /C calc',
      workspaceName: "CreaOne",
      workflowId: "wf-1",
      workflowStatus: "completed",
      round: 2,
      usage: {
        elapsedMs: 4200, calls: 3, inputTokens: 100, outputTokens: 50,
        partialCalls: 1, tokenLimit: 0, timeLimitMs: 0
      }
    }
  ];
  const csv = taskHistoryCsv(rows);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.match(csv, /"结束时间","状态","异常分类"/u);
  assert.match(csv, /"'=HYPERLINK\(""https:\/\/example\.invalid"",""打开""\)"/u);
  assert.match(csv, /"'  \+cmd\|"" \/C calc"/u);
  assert.match(csv, /"编排","2","'=HYPERLINK/u);
  assert.match(csv, /"4200","3","100","50","150","部分"/u);
  assert.equal(taskHistoryExportName("7d", "2026-12-16T12:34:00.000Z"), "creaone-task-history-7d-202612161234.csv");
});

test("导出客户端传递完整筛选条件并读取服务端截断元数据", async t => {
  apiClient.setConfig({ baseUrl: "http://127.0.0.1:47123", token: "export-token" });
  t.after(() => apiClient.setConfig({ baseUrl: "", token: "" }));
  let requestedUrl = "";
  let requestedAuth = "";
  t.mock.method(globalThis, "fetch", async (input, init) => {
    requestedUrl = String(input);
    requestedAuth = new Headers(init?.headers).get("Authorization") ?? "";
    return new Response("\uFEFF历史 CSV", {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "X-Creaone-Export-Records": "20000",
        "X-Creaone-Export-Truncated": "1",
        "X-Creaone-Export-Generated-At": "2026-12-16T12:00:00.000Z"
      }
    });
  });

  const exported = await apiClient.exportTaskHistory("30d", {
    query: "Maven 失败",
    status: "failed",
    issue: "network"
  });
  const url = new URL(requestedUrl);
  assert.equal(url.pathname, "/api/v1/activity/history/export");
  assert.equal(url.searchParams.get("range"), "30d");
  assert.equal(url.searchParams.get("q"), "Maven 失败");
  assert.equal(url.searchParams.get("status"), "failed");
  assert.equal(url.searchParams.get("issue"), "network");
  assert.equal(requestedAuth, "Bearer export-token");
  assert.deepEqual(exported, {
    csv: "\uFEFF历史 CSV",
    records: 20000,
    truncated: true,
    generatedAt: "2026-12-16T12:00:00.000Z"
  });
});

test("历史查询客户端传递异常分类筛选", async t => {
  apiClient.setConfig({ baseUrl: "http://127.0.0.1:47123", token: "history-token" });
  t.after(() => apiClient.setConfig({ baseUrl: "", token: "" }));
  let requestedUrl = "";
  t.mock.method(globalThis, "fetch", async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ code: 0, message: "ok", data: historyPage([]) }), {
      status: 200, headers: { "Content-Type": "application/json" }
    });
  });
  await apiClient.taskHistory("7d", { query: "Maven", status: "failed", issue: "network", before: "cursor-1" });
  const url = new URL(requestedUrl);
  assert.equal(url.pathname, "/api/v1/activity/history");
  assert.equal(url.searchParams.get("range"), "7d");
  assert.equal(url.searchParams.get("q"), "Maven");
  assert.equal(url.searchParams.get("status"), "failed");
  assert.equal(url.searchParams.get("issue"), "network");
  assert.equal(url.searchParams.get("before"), "cursor-1");
});

test("历史查询与导出支持外部取消、超时中文错误转换以及默认超时边界", async t => {
  assert.ok(TASK_HISTORY_TIMEOUT_MS >= 10_000 && TASK_HISTORY_TIMEOUT_MS <= 15_000);
  apiClient.setConfig({ baseUrl: "http://127.0.0.1:47123", token: "timeout-token" });
  t.after(() => apiClient.setConfig({ baseUrl: "", token: "" }));

  t.mock.method(globalThis, "fetch", async (_input, init) => new Promise((_resolve, reject) => {
    const onAbort = () => reject(init?.signal?.reason ?? new DOMException("已中止", "AbortError"));
    if (init?.signal?.aborted) onAbort();
    else init?.signal?.addEventListener("abort", onAbort, { once: true });
  }));

  await assert.rejects(
    apiClient.taskHistory("24h", { timeoutMs: 30 }),
    error => {
      const classified = classifyTaskHistoryError(error);
      return classified.state === "timeout" && /超时/u.test(classified.message);
    }
  );

  await assert.rejects(
    apiClient.exportTaskHistory("24h", { timeoutMs: 30 }),
    error => {
      const classified = classifyTaskHistoryError(error);
      return classified.state === "timeout" && /导出任务历史超时/u.test(classified.message);
    }
  );

  const controller = new AbortController();
  const promise = apiClient.taskHistory("7d", { signal: controller.signal, timeoutMs: 5_000 });
  controller.abort(new DOMException("切换筛选取消旧请求", "AbortError"));
  await assert.rejects(promise, error => isAbortError(error));
});

test("任务历史筛选状态辅助函数确保未知数量绝不显示为 0", () => {
  const sample = historyPage([historyRow("r1", 1)], { range: "24h", query: "foo", status: "all", issue: "all" });
  assert.equal(taskHistoryMatchesFilters(sample, "24h", "foo", "all", "all"), true);
  assert.equal(taskHistoryMatchesFilters(sample, "7d", "foo", "all", "all"), false);
  assert.equal(taskHistoryMatchesFilters(sample, "24h", "bar", "all", "all"), false);
  assert.equal(taskHistoryMatchesFilters(sample, "24h", "foo", "failed", "all"), false);
  assert.equal(taskHistoryMatchesFilters(sample, "24h", "foo", "all", "timeout"), false);
  assert.equal(taskHistoryFilterCountState(null, "loading", true), "loading");
  assert.equal(taskHistoryFilterCountState(null, "error", true), "unavailable");
  assert.equal(taskHistoryFilterCountState(null, "timeout", true), "unavailable");
  assert.equal(taskHistoryFilterCountState(null, "ready", false), "unavailable");
  assert.equal(taskHistoryFilterCountState(sample, "ready", true), "ready");
});

test("任务中心主视图挂载时触发历史加载与防竞态取消，筛选栏使用紧凑分隔样式", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const component = read("../src/components/TaskCenter.tsx");
  const css = read("../src/styles/tasks.css");
  const controlCss = read("../src/styles/project-control.css");

  assert.match(component, /const taskCenterOpen = visible \|\| mainView === "tasks";/);
  assert.match(component, /if \(!taskCenterOpen \|\| view !== "history" \|\| !online \|\| !pageVisible\)/);
  assert.match(component, /apiClient\.listActivity\(taskCenterOpen\)/);
  assert.match(component, /taskActivityPollInterval\(taskCenterOpen,/);
  assert.match(component, /historyRequestId\.current !== requestId/);
  assert.match(component, /className="task-filter-bar"/);
  assert.match(component, /className=\{`task-filter-chip is-\$\{key\}`\}/);
  assert.match(component, /task-count-skeleton/);
  assert.match(component, /className="task-retry-btn"/);
  assert.match(css, /\.task-page-body > header/);
  assert.match(css, /\.task-page-body > footer/);
  assert.match(css, /\.task-filter-chip\s*\{/);
  assert.match(css, /\.task-filter-count\s*\{/);
  assert.match(controlCss, /\.task-page-body > \.pc-tasks/);
});

test("仅无待核对写入的失败与已中断终态异常支持忽略，新异常会自动恢复提醒", () => {
  const t1 = "2026-12-26T10:30:00.000Z";
  const t2 = "2026-12-27T09:00:00.000Z";
  const failed = { sessionId: "s-failed", status: "failed", recoveryCount: 0, updatedAt: t1 };
  const interrupted = { sessionId: "s-interrupted", status: "interrupted", recoveryCount: 0, updatedAt: t1 };
  const pending = { sessionId: "s-pending", status: "pending", recoveryCount: 0, updatedAt: t1 };
  const writes = { sessionId: "s-writes", status: "interrupted", recoveryCount: 2, updatedAt: t1 };
  const running = { sessionId: "s-running", status: "running", recoveryCount: 0, updatedAt: t1 };
  const paused = { sessionId: "s-paused", status: "paused", recoveryCount: 0, updatedAt: t1 };
  const completed = { sessionId: "s-completed", status: "completed", recoveryCount: 0, updatedAt: t1 };
  const cancelled = { sessionId: "s-cancelled", status: "cancelled", recoveryCount: 0, updatedAt: t1 };

  assert.equal(canDismissTaskAttention(failed), true);
  assert.equal(canDismissTaskAttention(interrupted), true);
  assert.equal(canDismissTaskAttention(pending), false);
  assert.equal(canDismissTaskAttention(writes), false);
  assert.equal(canDismissTaskAttention(running), false);
  assert.equal(canDismissTaskAttention(paused), false);
  assert.equal(canDismissTaskAttention(completed), false);
  assert.equal(canDismissTaskAttention(cancelled), false);

  // 批量忽略会自动跳过待确认与写入待核对
  const dismissed = dismissTaskAttention({}, [failed, interrupted, pending, writes, running]);
  assert.deepEqual(Object.keys(dismissed), ["s-failed", "s-interrupted"]);
  assert.equal(isTaskAttentionDismissed(failed, dismissed), true);
  assert.equal(needsTaskAttention(failed, dismissed), false);
  assert.equal(isTaskAttentionDismissed(interrupted, dismissed), true);
  assert.equal(needsTaskAttention(interrupted, dismissed), false);
  assert.equal(needsTaskAttention(pending, dismissed), true);
  assert.equal(needsTaskAttention(writes, dismissed), true);

  // 重复忽略相同指纹保持引用不变
  assert.equal(dismissTaskAttention(dismissed, [failed, pending]), dismissed);

  // 同一会话产生新异常时间或状态变化后，旧忽略指纹自动失效
  const newerFailure = { ...failed, updatedAt: t2 };
  const statusChanged = { ...failed, status: "interrupted" };
  assert.equal(isTaskAttentionDismissed(newerFailure, dismissed), false);
  assert.equal(needsTaskAttention(newerFailure, dismissed), true);
  assert.equal(isTaskAttentionDismissed(statusChanged, dismissed), false);
  assert.equal(needsTaskAttention(statusChanged, dismissed), true);

  // 恢复单条提醒
  const restored = restoreTaskAttention(dismissed, "s-failed");
  assert.equal(needsTaskAttention(failed, restored), true);
  assert.equal(needsTaskAttention(interrupted, restored), false);
  assert.equal(restoreTaskAttention(restored, "s-not-exists"), restored);

  // 根据最新快照清理已删除、已恢复或已变更指纹的过期记录
  assert.equal(pruneDismissedTaskAttention(dismissed, [failed, interrupted]), dismissed);
  const pruned = pruneDismissedTaskAttention(dismissed, [
    { ...failed, updatedAt: t2 },
    { ...interrupted, status: "completed" }
  ]);
  assert.deepEqual(pruned, {});

  // 批量忽略遵守容量上限，保留最新记录
  const many = Array.from({ length: DISMISSED_TASK_ATTENTION_LIMIT + 5 }, (_, index) => ({
    sessionId: `s-${index}`,
    status: "failed",
    recoveryCount: 0,
    updatedAt: t1
  }));
  const capped = dismissTaskAttention({}, many);
  assert.equal(Object.keys(capped).length, DISMISSED_TASK_ATTENTION_LIMIT);
  assert.equal("s-0" in capped, false);
  assert.equal(`s-${DISMISSED_TASK_ATTENTION_LIMIT + 4}` in capped, true);
});

test("忽略异常持久化读写能安全处理空值、损坏数据与异常存储", () => {
  const map = new Map();
  const storage = {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: key => map.delete(key)
  };
  writeDismissedTaskAttention({ s1: "failed:2026-12-26T10:30:00.000Z" }, storage);
  assert.deepEqual(readDismissedTaskAttention(storage), { s1: "failed:2026-12-26T10:30:00.000Z" });
  writeDismissedTaskAttention({}, storage);
  assert.equal(map.has(DISMISSED_TASK_ATTENTION_KEY), false);

  map.set(DISMISSED_TASK_ATTENTION_KEY, "{broken");
  assert.deepEqual(readDismissedTaskAttention(storage), {});
  map.set(DISMISSED_TASK_ATTENTION_KEY, JSON.stringify(["not-object"]));
  assert.deepEqual(readDismissedTaskAttention(storage), {});
  map.set(DISMISSED_TASK_ATTENTION_KEY, JSON.stringify({ valid: "failed:t1", bad: 123, "": "x" }));
  assert.deepEqual(readDismissedTaskAttention(storage), { valid: "failed:t1" });

  const throwingStorage = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("blocked"); },
    removeItem: () => { throw new Error("blocked"); }
  };
  assert.deepEqual(readDismissedTaskAttention(throwingStorage), {});
  assert.doesNotThrow(() => writeDismissedTaskAttention({ s1: "failed:t1" }, throwingStorage));
});

test("任务中心与左侧会话状态均已接入需处理忽略、恢复与全部忽略", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const component = read("../src/components/TaskCenter.tsx");
  const css = read("../src/styles/tasks.css");

  assert.match(component, /isTaskAttentionDismissed\(activity, dismissed\)/);
  assert.match(component, /visibleRows\.filter\(\(row\) => needsTaskAttention\(row, dismissed\)\)/);
  assert.match(component, /const visibleRows = useMemo\(/);
  assert.match(component, /searchedCurrent\.filter\(\(row\) => needsTaskAttention\(row, dismissed\)\)/);
  assert.match(component, /sorted\.some\(\(row\) => needsTaskAttention\(row, dismissed\)\)/);
  assert.match(component, /pruneDismissedTaskAttention\(current, next\)/);
  assert.match(component, /className="task-dismiss-all"/);
  assert.match(component, /className="task-dismiss-action"/);
  assert.match(component, /className="task-dismiss-action is-dismissed"/);
  assert.match(component, /className="task-dismiss-spacer"/);
  assert.match(component, /className="task-dismissed-badge"/);
  assert.match(css, /\.task-dismiss-all\s*\{/);
  assert.match(css, /\.task-dismiss-action,/);
  assert.match(css, /\.task-dismiss-spacer\s*\{/);
  assert.match(css, /\.task-dismissed-badge\s*\{/);
});
