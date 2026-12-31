/**
 * 右侧 Diff 面板合并排序纯逻辑与交付验证卡 Git Checkpoint 兼容单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mergeDiffTimeline } from "../src/utils/diffTimeline.ts";
import { deriveDeliveryCardState } from "../src/utils/deliveryCard.ts";

test("mergeDiffTimeline 能将 file_snapshots 与 git_checkpoints 合并并按时间倒序排列", () => {
  const snapshots = [
    {
      id: "snap-1",
      turnId: "turn-old",
      filePath: "docs/notes.md",
      isNew: true,
      beforeHash: "",
      afterHash: "h1",
      additions: 12,
      deletions: 0,
      diffText: "+hello",
      reverted: false,
      createdAt: "2026-12-04T09:00:00.000Z"
    },
    {
      id: "snap-2",
      turnId: "turn-old",
      filePath: "docs/todo.md",
      isNew: false,
      beforeHash: "h0",
      afterHash: "h2",
      additions: 3,
      deletions: 2,
      diffText: "-a\n+b",
      reverted: true,
      createdAt: "2026-12-04T09:00:05.000Z"
    }
  ];

  const checkpoints = [
    {
      id: "cp-1",
      sessionId: "sess-1",
      turnId: "turn-mid",
      harnessId: "claude-code",
      beforeTree: "tree-0",
      afterTree: "tree-1",
      reverted: false,
      createdAt: "2026-12-04T09:30:00.000Z",
      files: [
        {
          filePath: "src/app.ts",
          isNew: false,
          isDeleted: false,
          additions: 8,
          deletions: 1,
          diffText: "@@ -1 +1 @@\n-old\n+new",
          reverted: false
        },
        {
          filePath: "src/legacy.ts",
          isNew: false,
          isDeleted: true,
          additions: 0,
          deletions: 20,
          diffText: "--- a/src/legacy.ts",
          reverted: false
        }
      ]
    },
    {
      id: "cp-2",
      sessionId: "sess-1",
      turnId: "turn-latest",
      harnessId: "codex",
      beforeTree: "tree-1",
      afterTree: "tree-2",
      reverted: true,
      createdAt: "2026-12-04T10:00:00.000Z",
      files: [
        {
          filePath: "src/auth.ts",
          isNew: true,
          isDeleted: false,
          additions: 15,
          deletions: 0,
          diffText: "+export const auth = true;",
          reverted: true
        }
      ]
    }
  ];

  const merged = mergeDiffTimeline(snapshots, checkpoints, {
    "turn-old": "creaone-native"
  });

  assert.equal(merged.groups.length, 3);
  // 按时间倒序：turn-latest (10:00) -> turn-mid (09:30) -> turn-old (09:00)
  assert.deepEqual(
    merged.groups.map((g) => g.turnId),
    ["turn-latest", "turn-mid", "turn-old"]
  );

  // 最新组 cp-2（已整轮回滚）
  assert.equal(merged.groups[0].source, "git_checkpoint");
  assert.equal(merged.groups[0].harnessId, "codex");
  assert.equal(merged.groups[0].hasActive, false);
  assert.equal(merged.groups[0].totalAdd, 15);
  assert.equal(merged.groups[0].totalDel, 0);

  // 中间组 cp-1（包含删除文件与修改文件，全部未撤销）
  assert.equal(merged.groups[1].source, "git_checkpoint");
  assert.equal(merged.groups[1].harnessId, "claude-code");
  assert.equal(merged.groups[1].hasActive, true);
  assert.equal(merged.groups[1].totalAdd, 8);
  assert.equal(merged.groups[1].totalDel, 21);
  assert.equal(merged.groups[1].items[1].isDeleted, true);

  // 最早组 snap（一个未撤销、一个已撤销，因此 hasActive 为 true）
  assert.equal(merged.groups[2].source, "file_snapshot");
  assert.equal(merged.groups[2].harnessId, "creaone-native");
  assert.equal(merged.groups[2].hasActive, true);
  assert.equal(merged.groups[2].totalAdd, 15);
  assert.equal(merged.groups[2].totalDel, 2);

  assert.equal(merged.totalFiles, 5);
  assert.equal(merged.activeFiles, 3);
  assert.equal(merged.items[0].filePath, "src/auth.ts");
});

test("mergeDiffTimeline 跳过无变更文件的空 GitCheckpoint", () => {
  const merged = mergeDiffTimeline([], [
    {
      id: "cp-empty",
      sessionId: "s1",
      turnId: "t1",
      harnessId: "claude-code",
      beforeTree: "a",
      afterTree: "a",
      reverted: false,
      createdAt: "2026-12-04T10:00:00.000Z",
      files: []
    }
  ]);
  assert.equal(merged.groups.length, 0);
  assert.equal(merged.totalFiles, 0);
});

test("deriveDeliveryCardState 兼容 checkpoint_created 与 git_checkpoints 集合", () => {
  const checkpoint = {
    id: "cp-1",
    sessionId: "s1",
    turnId: "t1",
    harnessId: "codex",
    beforeTree: "b1",
    afterTree: "a1",
    reverted: false,
    createdAt: "2026-12-04T10:00:00.000Z",
    files: [
      {
        filePath: "src/index.ts",
        isNew: false,
        isDeleted: false,
        additions: 5,
        deletions: 2,
        diffText: "+x",
        reverted: false
      }
    ]
  };
  const cpEvent = {
    id: "ev-cp-1",
    sessionId: "s1",
    seq: 1,
    role: "tool",
    type: "checkpoint_created",
    payload: { sessionId: "s1", turnId: "t1", checkpoint },
    createdAt: "2026-12-04T10:00:00.000Z"
  };

  const state = deriveDeliveryCardState([cpEvent], [], [checkpoint]);
  assert.equal(state.status, "unverified");
  assert.deepEqual(state.changedFiles, ["src/index.ts"]);

  // 无验证记录时全部撤销回退为 empty
  const emptyAfterRevert = deriveDeliveryCardState(
    [cpEvent],
    [],
    [{ ...checkpoint, reverted: true }]
  );
  assert.equal(emptyAfterRevert.status, "empty");
  assert.deepEqual(emptyAfterRevert.changedFiles, []);

  // 曾验证通过后全部撤销才进入 stale（防止继续显示已通过）
  const verifyEvent = {
    id: "ev-verify",
    sessionId: "s1",
    seq: 2,
    role: "tool",
    type: "tool_result",
    payload: {
      turnId: "t1",
      callId: "c-v",
      toolName: "run_project_action",
      ok: true,
      summary: "测试通过",
      output: {
        kind: "project_action_result",
        actionId: "test_class",
        actionLabel: "运行指定测试类",
        status: "passed",
        commandPreview: "mvn test",
        workingDir: "D:\\repo",
        jdkHome: "C:\\jdk8",
        jdkVersion: "1.8.0",
        exitCode: 0,
        durationMs: 800,
        truncated: false,
        summary: "测试通过",
        logExcerpt: "",
        executedAt: "2026-12-04T10:00:05.000Z"
      }
    },
    createdAt: "2026-12-04T10:00:05.000Z"
  };

  const staleAfterRevert = deriveDeliveryCardState(
    [cpEvent, verifyEvent],
    [],
    [{ ...checkpoint, reverted: true }]
  );
  assert.equal(staleAfterRevert.status, "stale");
  assert.deepEqual(staleAfterRevert.changedFiles, []);
});

test("mergeDiffTimeline 支持 worktree_task 投影、状态过滤与时间倒序归并", () => {
  const checkpoints = [
    {
      id: "cp-early",
      sessionId: "s1",
      turnId: "turn-1",
      harnessId: "claude-code",
      beforeTree: "b0",
      afterTree: "a0",
      reverted: false,
      createdAt: "2026-12-04T10:00:00.000Z",
      files: [
        {
          filePath: "src/main.ts",
          isNew: false,
          isDeleted: false,
          additions: 4,
          deletions: 1,
          diffText: "+ok",
          reverted: false
        }
      ]
    }
  ];

  const tasks = [
    {
      id: "task-running",
      sessionId: "s1",
      parentTurnId: "turn-2",
      masterHarness: "claude-code",
      workerHarness: "codex",
      role: "运行中任务",
      taskPrompt: "还在执行",
      mode: "workspace_write",
      modelId: "",
      status: "running",
      worktreePath: "D:\\wt\\running",
      worktreeBranch: "creaone/wt/running1",
      summary: null,
      errorMessage: null,
      files: [{ filePath: "src/wip.ts", isNew: true, isDeleted: false, additions: 1, deletions: 0, diffText: "+", reverted: false }],
      createdAt: "2026-12-04T10:05:00.000Z",
      startedAt: "2026-12-04T10:05:01.000Z",
      finishedAt: null,
      mergedAt: null
    },
    {
      id: "task-empty",
      sessionId: "s1",
      parentTurnId: "turn-2",
      masterHarness: "claude-code",
      workerHarness: "creaone-native",
      role: "只读调研",
      taskPrompt: "调研文档",
      mode: "read_only",
      modelId: "",
      status: "completed",
      worktreePath: null,
      worktreeBranch: null,
      summary: "无文件修改",
      errorMessage: null,
      files: [],
      createdAt: "2026-12-04T10:06:00.000Z",
      startedAt: "2026-12-04T10:06:01.000Z",
      finishedAt: "2026-12-04T10:06:10.000Z",
      mergedAt: null
    },
    {
      id: "task-completed",
      sessionId: "s1",
      parentTurnId: "turn-2",
      masterHarness: "claude-code",
      workerHarness: "codex",
      role: "后端接口实现",
      taskPrompt: "实现接口",
      mode: "workspace_write",
      modelId: "gpt-5-codex",
      status: "completed",
      worktreePath: "D:\\wt\\done",
      worktreeBranch: "creaone/wt/12345678",
      summary: "完成路由实现",
      errorMessage: null,
      files: [
        {
          filePath: "src/server.ts",
          isNew: false,
          isDeleted: false,
          additions: 20,
          deletions: 5,
          diffText: "+route",
          reverted: false
        }
      ],
      createdAt: "2026-12-04T10:01:00.000Z",
      startedAt: "2026-12-04T10:01:01.000Z",
      finishedAt: "2026-12-04T10:02:00.000Z",
      mergedAt: null
    },
    {
      id: "task-merged",
      sessionId: "s1",
      parentTurnId: "turn-2",
      masterHarness: "claude-code",
      workerHarness: "creaone-native",
      role: "文档补充",
      taskPrompt: "补充说明",
      mode: "workspace_write",
      modelId: "",
      status: "merged",
      worktreePath: null,
      worktreeBranch: "creaone/wt/87654321",
      summary: "已合入",
      errorMessage: null,
      files: [
        {
          filePath: "docs/api.md",
          isNew: true,
          isDeleted: false,
          additions: 10,
          deletions: 0,
          diffText: "+api",
          reverted: false
        }
      ],
      createdAt: "2026-12-04T10:03:00.000Z",
      startedAt: "2026-12-04T10:03:01.000Z",
      finishedAt: "2026-12-04T10:03:20.000Z",
      mergedAt: "2026-12-04T10:04:00.000Z"
    },
    {
      id: "task-discarded",
      sessionId: "s1",
      parentTurnId: "turn-1",
      masterHarness: "claude-code",
      workerHarness: "codex",
      role: "废弃方案",
      taskPrompt: "试探改动",
      mode: "workspace_write",
      modelId: "",
      status: "discarded",
      worktreePath: null,
      worktreeBranch: "creaone/wt/deadbeef",
      summary: "已放弃",
      errorMessage: null,
      files: [
        {
          filePath: "src/tmp.ts",
          isNew: true,
          isDeleted: false,
          additions: 3,
          deletions: 0,
          diffText: "+tmp",
          reverted: false
        }
      ],
      createdAt: "2026-12-04T09:50:00.000Z",
      startedAt: "2026-12-04T09:50:01.000Z",
      finishedAt: "2026-12-04T09:51:00.000Z",
      mergedAt: null
    }
  ];

  const merged = mergeDiffTimeline([], checkpoints, {}, tasks);

  // 应只投影 cp-early + 3 个有效 worktree_task（共 4 组），按时间倒序
  assert.deepEqual(
    merged.groups.map((g) => g.key),
    ["wt:task-merged", "wt:task-completed", "cp:cp-early", "wt:task-discarded"]
  );

  const mergedGroup = merged.groups[0];
  assert.equal(mergedGroup.source, "worktree_task");
  assert.equal(mergedGroup.taskId, "task-merged");
  assert.equal(mergedGroup.taskStatus, "merged");
  assert.equal(mergedGroup.taskRole, "文档补充");
  assert.equal(mergedGroup.worktreeBranch, "creaone/wt/87654321");
  assert.equal(mergedGroup.workerHarness, "creaone-native");
  assert.equal(mergedGroup.hasActive, false);

  const completedGroup = merged.groups[1];
  assert.equal(completedGroup.source, "worktree_task");
  assert.equal(completedGroup.taskStatus, "completed");
  assert.equal(completedGroup.workerHarness, "codex");
  assert.equal(completedGroup.hasActive, true);
  assert.equal(completedGroup.totalAdd, 20);
  assert.equal(completedGroup.totalDel, 5);

  const discardedGroup = merged.groups[3];
  assert.equal(discardedGroup.hasActive, false);
  assert.equal(discardedGroup.items[0].reverted, true);

  // cp-early (1) + task-merged (1) + task-completed (1) 均非 reverted，discarded 为 reverted
  assert.equal(merged.totalFiles, 4);
  assert.equal(merged.activeFiles, 3);
});

test("mergeDiffTimeline 透传 Worktree 任务的越界文件清单，供 Diff 面板禁用采纳", () => {
  const base = {
    sessionId: "s1",
    parentTurnId: "turn-9",
    masterHarness: "claude-code",
    workerHarness: "codex",
    role: "实现",
    taskPrompt: "只改 b.ts",
    mode: "workspace_write",
    modelId: "",
    status: "completed",
    worktreePath: "/wt",
    worktreeBranch: "creaone/wt/x",
    summary: null,
    errorMessage: null,
    files: [{ filePath: "src/a.ts", isNew: false, isDeleted: false, additions: 1, deletions: 0, diffText: "+", reverted: false }],
    startedAt: "2026-12-04T10:05:01.000Z",
    finishedAt: "2026-12-04T10:06:00.000Z",
    mergedAt: null
  };
  const merged = mergeDiffTimeline([], [], {}, [
    { ...base, id: "task-oos", createdAt: "2026-12-04T10:05:00.000Z", fileScope: ["src/b.ts"], outOfScopeFiles: ["src/a.ts"] },
    {
      ...base, id: "task-clean", createdAt: "2026-12-04T10:07:00.000Z", finishedAt: "2026-12-04T10:08:00.000Z",
      fileScope: ["src/a.ts"], outOfScopeFiles: []
    }
  ]);
  assert.deepEqual(merged.groups.map((group) => group.key), ["wt:task-clean", "wt:task-oos"]);
  assert.deepEqual(merged.groups[1].taskOutOfScopeFiles, ["src/a.ts"]);
  // 没有越界文件时不写该字段，旧记录保持原样
  assert.equal("taskOutOfScopeFiles" in merged.groups[0], false);
});

test("A-3：failed / cancelled 保留工作树的任务进入时间线，且 WorktreeActions 隐藏合并送审只提供丢弃", async () => {
  const { readFileSync } = await import("node:fs");
  const base = {
    sessionId: "s1",
    parentTurnId: "turn-a3",
    masterHarness: "claude-code",
    workerHarness: "codex",
    role: "后端",
    taskPrompt: "改动",
    mode: "workspace_write",
    modelId: "",
    worktreePath: "/wt-a3",
    worktreeBranch: "creaone/wt/a3",
    summary: null,
    errorMessage: "中断",
    startedAt: "2026-12-04T10:05:01.000Z",
    finishedAt: "2026-12-04T10:06:00.000Z",
    mergedAt: null,
    createdAt: "2026-12-04T10:05:00.000Z"
  };
  const merged = mergeDiffTimeline([], [], {}, [
    { ...base, id: "t-failed-empty", status: "failed", files: [] },
    {
      ...base,
      id: "t-cancelled-dirty",
      status: "cancelled",
      files: [{ filePath: "src/c.ts", isNew: true, isDeleted: false, additions: 3, deletions: 0, diffText: "+x", reverted: false }]
    },
    { ...base, id: "t-failed-cleaned", status: "failed", worktreePath: null, files: [] }
  ]);
  assert.deepEqual(merged.groups.map(g => g.taskId).sort(), ["t-cancelled-dirty", "t-failed-empty"]);
  assert.equal(merged.groups.every(g => g.hasWorktree === true), true);

  const actionsSrc = readFileSync(new URL("../src/components/WorktreeActions.tsx", import.meta.url), "utf8");
  assert.match(actionsSrc, /const canAdopt = group\.taskStatus === "completed"/u);
  assert.match(actionsSrc, /data-testid="task-discard"/u);
  const diffGroupSrc = readFileSync(new URL("../src/components/DiffGroup.tsx", import.meta.url), "utf8");
  assert.match(diffGroupSrc, /group\.taskStatus === "failed" \|\| group\.taskStatus === "cancelled"/u);
  const rightPanelSrc = readFileSync(new URL("../src/components/RightPanel.tsx", import.meta.url), "utf8");
  assert.match(rightPanelSrc, /task\.status === "completed" \|\| task\.status === "failed" \|\| task\.status === "cancelled"/u);
});
