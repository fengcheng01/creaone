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
  formatCancelTaskFeedback,
  hasAgentTaskDiffFiles,
  isAgentTaskActive,
  resolveAgentTaskModeLabel,
  resolveAgentTaskStatusMeta,
  summarizeAgentTaskFiles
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
