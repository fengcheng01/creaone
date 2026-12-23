/**
 * 多 Agent 协同任务 SSE 状态归并、进度跟踪与展示辅助纯逻辑单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  applyTaskCompleted,
  applyTaskDiscarded,
  applyTaskDispatched,
  applyTaskMerged,
  applyTaskProgress,
  applyWorktreeReady,
  approvalBelongsToTask,
  computeGroupActiveSpan,
  computeGroupWallClockSpan,
  formatCancelTaskFeedback,
  formatElapsedDuration,
  formatUsageSummary,
  hasAgentTaskDiffFiles,
  isAgentTaskActive,
  isAgentTaskMergeBlocked,
  resolveAgentTaskGroupHeadline,
  resolveAgentTaskGroupView,
  resolveAgentTaskModeLabel,
  resolveAgentTaskOutOfScope,
  resolveAgentTaskStatusMeta,
  resolveBackgroundStopTurnId,
  resolveBackgroundWorkerState,
  summarizeAgentTaskFiles,
  summarizeAgentTaskGroup
} from "../src/utils/agentTasks.ts";

function createTask(overrides = {}) {
  return {
    id: "task-1",
    sessionId: "sess-1",
    parentTurnId: "turn-1",
    masterHarness: "claude-code",
    workerHarness: "codex",
    role: "后端路由实现",
    taskPrompt: "实现 /tasks 接口",
    mode: "workspace_write",
    modelId: "gpt-5-codex",
    status: "queued",
    worktreePath: "D:\\wt\\task-1",
    worktreeBranch: null,
    summary: null,
    errorMessage: null,
    files: [],
    createdAt: "2026-12-04T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    mergedAt: null,
    ...overrides
  };
}

test("多 Agent 任务 SSE 事件全链路状态归并（dispatch -> progress -> worktree_ready -> completed -> merged / discarded）", () => {
  let tasks = [];
  let progressMap = {};

  // 1. 派发两项任务，校验按 createdAt 倒序排列
  const t1 = createTask({ id: "task-1", createdAt: "2026-12-04T10:00:00.000Z" });
  const t2 = createTask({
    id: "task-2",
    role: "办公文档生成",
    workerHarness: "creaone-native",
    mode: "read_only",
    worktreePath: null,
    createdAt: "2026-12-04T10:01:00.000Z"
  });

  tasks = applyTaskDispatched(tasks, { sessionId: "sess-1", turnId: "turn-1", task: t1 });
  tasks = applyTaskDispatched(tasks, { sessionId: "sess-1", turnId: "turn-1", task: t2 });
  assert.deepEqual(
    tasks.map((t) => t.id),
    ["task-2", "task-1"]
  );
  assert.equal(isAgentTaskActive(tasks[1].status), true);

  // 2. 推送 task_progress 推进 queued -> running，并记录最新工具进度
  const p1 = applyTaskProgress(tasks, progressMap, {
    sessionId: "sess-1",
    turnId: "turn-1",
    taskId: "task-1",
    workerHarness: "codex",
    role: "后端路由实现",
    status: "running",
    message: "正在编写 server.ts 路由",
    toolName: "edit_file"
  });
  tasks = p1.tasks;
  progressMap = p1.progressMap;
  assert.equal(tasks.find((t) => t.id === "task-1")?.status, "running");
  assert.equal(progressMap["task-1"]?.message, "正在编写 server.ts 路由");
  assert.equal(progressMap["task-1"]?.toolName, "edit_file");

  // 3. 推送 worktree_ready 补全分支名
  tasks = applyWorktreeReady(tasks, {
    sessionId: "sess-1",
    turnId: "turn-1",
    taskId: "task-1",
    workerHarness: "codex",
    role: "后端路由实现",
    worktreeBranch: "creaone/wt/task1111",
    filesCount: 1,
    additions: 18,
    deletions: 2
  });
  assert.equal(tasks.find((t) => t.id === "task-1")?.worktreeBranch, "creaone/wt/task1111");

  // 4. 推送 task_completed 进入 completed 终态
  const diffFiles = [
    {
      filePath: "src/runtime/server.ts",
      isNew: false,
      isDeleted: false,
      additions: 18,
      deletions: 2,
      diffText: "@@ -1 +1 @@\n-a\n+b",
      reverted: false
    }
  ];
  tasks = applyTaskCompleted(tasks, {
    sessionId: "sess-1",
    turnId: "turn-1",
    task: {
      ...t1,
      status: "completed",
      worktreeBranch: "creaone/wt/task1111",
      summary: "已完成路由挂载并跑通测试",
      files: diffFiles,
      finishedAt: "2026-12-04T10:02:00.000Z"
    }
  });
  const doneTask = tasks.find((t) => t.id === "task-1");
  assert.equal(doneTask?.status, "completed");
  assert.equal(hasAgentTaskDiffFiles(doneTask), true);
  assert.deepEqual(summarizeAgentTaskFiles(doneTask), {
    filesCount: 1,
    additions: 18,
    deletions: 2
  });

  // 5. 迟到的 task_progress 不应把终态 completed 回退覆盖为 running
  const lateProgress = applyTaskProgress(tasks, progressMap, {
    sessionId: "sess-1",
    turnId: "turn-1",
    taskId: "task-1",
    workerHarness: "codex",
    role: "后端路由实现",
    status: "running",
    message: "延迟消息"
  });
  tasks = lateProgress.tasks;
  assert.equal(tasks.find((t) => t.id === "task-1")?.status, "completed");

  // 6. task_merged 与 task_discarded 正确推进对应任务终态
  tasks = applyTaskMerged(tasks, {
    sessionId: "sess-1",
    taskId: "task-1",
    mergedFiles: ["src/runtime/server.ts"],
    checkpointId: "cp-merge-1",
    task: {
      ...doneTask,
      status: "merged",
      mergedAt: "2026-12-04T10:03:00.000Z"
    }
  });
  assert.equal(tasks.find((t) => t.id === "task-1")?.status, "merged");

  tasks = applyTaskDiscarded(tasks, {
    sessionId: "sess-1",
    taskId: "task-2",
    task: {
      ...t2,
      status: "discarded"
    }
  });
  assert.equal(tasks.find((t) => t.id === "task-2")?.status, "discarded");
});

test("任务状态中文文案与运行模式标签解析", () => {
  assert.deepEqual(resolveAgentTaskStatusMeta("queued"), { label: "排队中", tone: "queued" });
  assert.deepEqual(resolveAgentTaskStatusMeta("running"), { label: "执行中", tone: "running" });
  assert.deepEqual(resolveAgentTaskStatusMeta("completed"), { label: "已完成", tone: "completed" });
  assert.deepEqual(resolveAgentTaskStatusMeta("failed"), { label: "已失败", tone: "failed" });
  assert.deepEqual(resolveAgentTaskStatusMeta("cancelled"), { label: "已中止", tone: "cancelled" });
  assert.deepEqual(resolveAgentTaskStatusMeta("merged"), { label: "已合并", tone: "merged" });
  assert.deepEqual(resolveAgentTaskStatusMeta("discarded"), { label: "已丢弃", tone: "discarded" });

  assert.equal(resolveAgentTaskModeLabel("read_only", false), "只读协作");
  assert.equal(resolveAgentTaskModeLabel("workspace_write", true), "独立 Worktree");
  assert.equal(resolveAgentTaskModeLabel("workspace_write", false), "工作区写入");
});

test("ISS-001: formatCancelTaskFeedback 根据 cancelled 真值区分取消提示文案", () => {
  const task = createTask({ role: "后端路由实现" });
  assert.equal(
    formatCancelTaskFeedback(task, true),
    "已中止协同任务「后端路由实现」"
  );
  assert.equal(
    formatCancelTaskFeedback(task, false),
    "协同任务「后端路由实现」已结束，无需中止"
  );
  assert.equal(
    formatCancelTaskFeedback({ role: "  " }, false),
    "协同任务「协同任务」已结束，无需中止"
  );
  assert.equal(
    formatCancelTaskFeedback({ role: "unified" }, false),
    "协同任务「统一实现」已结束，无需中止"
  );
});

test("自主协同分组计数：等待审批优先于运行中，完成含已采纳，越界单独计数", () => {
  const tasks = [
    createTask({ id: "a", status: "completed" }),
    createTask({ id: "b", status: "merged" }),
    createTask({ id: "c", status: "running" }),
    createTask({ id: "d", status: "queued" }),
    createTask({ id: "e", status: "failed" }),
    createTask({ id: "f", status: "running", outOfScopeFiles: ["src/x.ts"] }),
  ];
  const summary = summarizeAgentTaskGroup(tasks, ["f"]);
  assert.equal(summary.total, 6);
  assert.equal(summary.completed, 2);
  assert.equal(summary.running, 1);
  assert.equal(summary.waitingApproval, 1);
  assert.equal(summary.queued, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.outOfScope, 1);
  // 已结束的任务即使出现在挂起集合里也不再计为等待审批
  assert.equal(summarizeAgentTaskGroup(tasks, ["a", "f"]).waitingApproval, 1);
});

test("分组头文案按优先级列出状态并附带墙钟耗时", () => {
  const base = { total: 3, completed: 0, running: 0, queued: 0, waitingApproval: 0, failed: 0, cancelled: 0, discarded: 0, outOfScope: 0 };
  assert.equal(
    resolveAgentTaskGroupHeadline({ ...base, waitingApproval: 1, completed: 1, failed: 1 }, 72_000),
    "3 个子 Agent · 1 等待审批 · 1 完成 · 1 失败 ｜ 1 分 12 秒"
  );
  assert.equal(resolveAgentTaskGroupHeadline({ ...base, completed: 2, running: 1 }, 59_000), "3 个子 Agent · 1 运行中 · 2 完成 ｜ 59 秒");
  assert.equal(resolveAgentTaskGroupHeadline({ ...base, discarded: 3 }, 0), "3 个子 Agent · 3 已丢弃");
  // 有完成或运行中的任务时不再单独强调丢弃数
  assert.equal(resolveAgentTaskGroupHeadline({ ...base, total: 2, completed: 1, discarded: 1 }, 1000), "2 个子 Agent · 1 完成 ｜ 1 秒");
  assert.equal(formatElapsedDuration(-5), "0 秒");
  assert.equal(formatElapsedDuration(3_783_000), "1 小时 3 分");
});

test("双口径耗时：墙钟取首尾跨度，活跃耗时按区间并集且并行不叠加", () => {
  const now = Date.parse("2026-12-04T10:10:00.000Z");
  const t1 = createTask({ id: "t1", status: "completed", startedAt: "2026-12-04T10:00:00.000Z", finishedAt: "2026-12-04T10:02:00.000Z" });
  const t2 = createTask({
    id: "t2", status: "completed", createdAt: "2026-12-04T10:00:30.000Z",
    startedAt: "2026-12-04T10:01:00.000Z", finishedAt: "2026-12-04T10:04:00.000Z"
  });
  // 并行阶段：墙钟 10:00→10:04，并集 10:00–10:02 ∪ 10:01–10:04；逐项相加会得到 300 秒
  assert.equal(computeGroupWallClockSpan([t1, t2], now), 240_000);
  assert.equal(computeGroupActiveSpan([t1, t2], now), 240_000);
  // 任务间隔计入墙钟但不计入活跃耗时
  const t3 = createTask({ id: "t3", status: "completed", startedAt: "2026-12-04T10:06:00.000Z", finishedAt: "2026-12-04T10:07:00.000Z" });
  assert.equal(computeGroupWallClockSpan([t1, t2, t3], now), 420_000);
  assert.equal(computeGroupActiveSpan([t1, t2, t3], now), 300_000);
  // 仍有任务在跑：两个口径都计到当前时刻
  const running = createTask({ id: "t4", status: "running", startedAt: "2026-12-04T10:08:00.000Z" });
  assert.equal(computeGroupWallClockSpan([t1, running], now), 600_000);
  assert.equal(computeGroupActiveSpan([t1, running], now), 240_000);
  // 排队中的任务尚未开始：不产生活跃区间，但按创建时刻计入墙钟
  const queued = createTask({ id: "t5", status: "queued", createdAt: "2026-12-04T09:59:00.000Z", startedAt: null });
  assert.equal(computeGroupActiveSpan([queued], now), 0);
  assert.equal(computeGroupWallClockSpan([queued], now), now - Date.parse("2026-12-04T09:59:00.000Z"));
  assert.equal(computeGroupWallClockSpan([], now), 0);
});

test("越界改动阻断采纳；审批按 Worker 调用标识或申请人归属到子 Agent", () => {
  assert.deepEqual(resolveAgentTaskOutOfScope({}), []);
  assert.equal(isAgentTaskMergeBlocked({ status: "completed", outOfScopeFiles: ["src/a.ts"] }), true);
  assert.equal(isAgentTaskMergeBlocked({ status: "completed", outOfScopeFiles: [] }), false);
  assert.equal(isAgentTaskMergeBlocked({ status: "merged", outOfScopeFiles: ["src/a.ts"] }), false);
  assert.equal(approvalBelongsToTask({ callId: "task-1:call-9" }, "task-1"), true);
  assert.equal(approvalBelongsToTask({ callId: "task-10:call-9" }, "task-1"), false);
  assert.equal(approvalBelongsToTask({ callId: "call-1", applicants: [{ taskId: "task-1" }] }, "task-1"), true);
  assert.equal(approvalBelongsToTask({ callId: "call-1" }, "task-1"), false);
  assert.equal(formatUsageSummary(undefined), "暂无用量");
  assert.equal(
    formatUsageSummary({ inputTokens: 234, outputTokens: 56, cachedInputTokens: 100, calls: 3 }),
    "输入 234 · 输出 56 · 缓存命中 100 · 3 次调用"
  );
});

test("后台 Worker 状态由服务端任务记录推导：后台运行中 / 可汇总", () => {
  const running = createTask({ status: "running" });
  assert.deepEqual(resolveBackgroundWorkerState([running], false), { activeCount: 1, awaitingWorkers: false, readyToSummarize: false });
  assert.deepEqual(resolveBackgroundWorkerState([running], true), { activeCount: 1, awaitingWorkers: true, readyToSummarize: false });
  const done = createTask({ id: "done", status: "completed" });
  assert.deepEqual(resolveBackgroundWorkerState([running, done], true), { activeCount: 1, awaitingWorkers: true, readyToSummarize: false });
  // 失败同样是终态：全部落定即可汇总
  assert.deepEqual(resolveBackgroundWorkerState([done, createTask({ id: "f", status: "failed" })], true),
    { activeCount: 0, awaitingWorkers: false, readyToSummarize: true });
  assert.deepEqual(resolveBackgroundWorkerState([done], false), { activeCount: 0, awaitingWorkers: false, readyToSummarize: false });
  assert.deepEqual(resolveBackgroundWorkerState([], true), { activeCount: 0, awaitingWorkers: false, readyToSummarize: false });
});

test("「停止全部」只针对仍在运行的后台任务所属轮次；主 Agent 未结束或没有后台任务时不提供入口", () => {
  const running = createTask({ id: "r1", status: "running", parentTurnId: "turn-9" });
  const queued = createTask({ id: "q1", status: "queued", parentTurnId: "turn-9" });
  const done = createTask({ id: "d1", status: "completed", parentTurnId: "turn-8" });
  const earlier = createTask({ id: "e1", status: "cancelled", parentTurnId: "turn-7" });
  // 主 Agent 已结束：取第一个仍在运行或排队的任务所属的轮次，迟到的停止请求不会波及后来启动的轮次。
  assert.equal(resolveBackgroundStopTurnId([done, running, queued], true), "turn-9");
  assert.equal(resolveBackgroundStopTurnId([queued], true), "turn-9");
  // 主 Agent 仍在生成：输入框的「停止」负责整轮，不提供后台停止入口。
  assert.equal(resolveBackgroundStopTurnId([running], false), null);
  // 没有仍在运行的后台任务（全部落定、被取消或为空）时没有入口。
  assert.equal(resolveBackgroundStopTurnId([done, earlier], true), null);
  assert.equal(resolveBackgroundStopTurnId([], true), null);
});

test("分组卡片展示规则：需要关注时默认展开，汇总入口只给主 Agent 提前退出的轮次", () => {
  const running = createTask({ status: "running" });
  const waiting = createTask({ id: "w", status: "running" });
  const failed = createTask({ id: "f", status: "failed" });
  const done = createTask({ id: "d", status: "completed" });

  // 运行中：默认展开；主 Agent 未结束时不显示后台运行态
  let view = resolveAgentTaskGroupView([running, done], [], { turnEnded: false, masterExitedEarly: false });
  assert.equal(view.expandedByDefault, true);
  assert.equal(view.awaitingWorkers, false);
  assert.equal(view.showSummarize, false);
  // 主 Agent 已结束而 Worker 仍在跑：后台运行态，尚不能汇总
  view = resolveAgentTaskGroupView([running, done], [], { turnEnded: true, masterExitedEarly: true });
  assert.deepEqual([view.expandedByDefault, view.awaitingWorkers, view.showSummarize], [true, true, false]);
  // 等待审批或失败同样需要关注
  assert.equal(resolveAgentTaskGroupView([done, waiting], ["w"], { turnEnded: false, masterExitedEarly: false }).expandedByDefault, true);
  assert.equal(resolveAgentTaskGroupView([done, failed], [], { turnEnded: true, masterExitedEarly: false }).expandedByDefault, true);
  // 全部正常落定：默认收起；主 Agent 是等待后才结束的，不提供重复的汇总入口
  view = resolveAgentTaskGroupView([done], [], { turnEnded: true, masterExitedEarly: false });
  assert.deepEqual([view.expandedByDefault, view.awaitingWorkers, view.showSummarize], [false, false, false]);
  // 主 Agent 提前退出且全部落定：显示「让主 Agent 汇总结果」；有失败任务时列表保持展开
  view = resolveAgentTaskGroupView([done, createTask({ id: "d2", status: "completed" })], [], { turnEnded: true, masterExitedEarly: true });
  assert.deepEqual([view.expandedByDefault, view.showSummarize], [false, true]);
  view = resolveAgentTaskGroupView([done, failed], [], { turnEnded: true, masterExitedEarly: true });
  assert.deepEqual([view.expandedByDefault, view.showSummarize], [true, true]);
  // 主 Agent 还在运行时不显示汇总入口，即使任务已全部结束
  assert.equal(resolveAgentTaskGroupView([done], [], { turnEnded: false, masterExitedEarly: true }).showSummarize, false);
});
