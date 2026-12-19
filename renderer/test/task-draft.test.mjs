/** 试改送审预览的纯逻辑与改动区投影单元测试 */

import test from "node:test";
import assert from "node:assert/strict";
import { mergeDiffTimeline } from "../src/utils/diffTimeline.ts";
import {
  draftOriginLabels,
  draftSelection,
  draftSubmitFeedback,
  draftSubmitInput,
  draftSubmittedLabel,
  initialDraftExclusions
} from "../src/utils/taskDraft.ts";

const file = (filePath, additions, deletions, origin, excludable = origin !== "agent") => ({
  filePath,
  additions,
  deletions,
  origin,
  excludable
});

const preview = {
  taskId: "task-1",
  role: "后端接口实现",
  worktreeBranch: "creaone/wt/12345678",
  target: { repoRoot: "/repo", branch: "main", head: "a".repeat(40) },
  files: [
    file("src/api.ts", 10, 2, "agent"),
    file("src/api.test.ts", 30, 0, "trial"),
    file("src/util.ts", 4, 1, "trial-modified")
  ],
  additions: 44,
  deletions: 3,
  trial: { files: 2, additions: 34, deletions: 1 },
  excluded: [{ filePath: ".env.local", reason: "含疑似密钥（OpenAI 或 Anthropic 风格密钥），未带入候选" }],
  blockers: [],
  canSubmit: true,
  previewDigest: "d".repeat(64),
  previewedAt: "2026-12-19T08:00:00.000Z"
};

const draft = {
  candidateTree: "c".repeat(40),
  previewDigest: "d".repeat(64),
  submittedAt: "2026-12-19T08:05:00.000Z",
  excludeFiles: ["src/api.test.ts"],
  overrides: [{ path: "src/api.test.ts", entry: null }],
  trialFiles: 1
};

test("默认沿用上一次送审的排除项，这次预览里不可排除的文件不再排除", () => {
  assert.deepEqual([...initialDraftExclusions(preview)], []);
  assert.deepEqual([...initialDraftExclusions(preview, draft)], ["src/api.test.ts"]);
  // Agent 原有内容不可排除，即使出现在旧的排除清单里也不勾掉。
  assert.deepEqual(
    [...initialDraftExclusions(preview, { ...draft, excludeFiles: ["src/api.ts", "src/gone.ts", "src/util.ts"] })],
    ["src/util.ts"]
  );
});

test("候选范围按勾选结果统计，排除的试改不计入", () => {
  assert.deepEqual(draftSelection(preview, new Set()), {
    files: 3,
    additions: 44,
    deletions: 3,
    trialFiles: 2,
    excludedCount: 0
  });
  assert.deepEqual(draftSelection(preview, new Set(["src/api.test.ts"])), {
    files: 2,
    additions: 14,
    deletions: 3,
    trialFiles: 1,
    excludedCount: 1
  });
  assert.deepEqual(draftSelection(preview, new Set(["src/api.test.ts", "src/util.ts"])), {
    files: 1,
    additions: 10,
    deletions: 2,
    trialFiles: 0,
    excludedCount: 2
  });
  // 不在预览里的路径不产生影响。
  assert.equal(draftSelection(preview, new Set(["src/unknown.ts"])).excludedCount, 0);
});

test("提交载荷始终带确认标记与预览摘要，只在确有排除时带排序后的排除清单", () => {
  const empty = draftSubmitInput(preview, new Set());
  assert.deepEqual(empty, { confirmed: true, previewDigest: preview.previewDigest });
  assert.equal("excludeFiles" in empty, false);
  assert.deepEqual(draftSubmitInput(preview, new Set(["src/util.ts", "src/api.test.ts"])), {
    confirmed: true,
    previewDigest: preview.previewDigest,
    excludeFiles: ["src/api.test.ts", "src/util.ts"]
  });
});

test("送审提示如实区分重复提交、换回原始内容与包含试改的候选", () => {
  const task = { role: "后端接口实现", draft };
  assert.equal(
    draftSubmitFeedback({ task, candidateTree: draft.candidateTree, previewDigest: draft.previewDigest, reused: true }),
    "这份试改已经送审过，「后端接口实现」的候选没有变化"
  );
  assert.equal(
    draftSubmitFeedback({ task, candidateTree: draft.candidateTree, previewDigest: draft.previewDigest, reused: false }),
    "已送审：「后端接口实现」的候选含 1 个试改文件，已排除 1 个"
  );
  assert.equal(
    draftSubmitFeedback({
      task: { role: "后端接口实现", draft: { ...draft, trialFiles: 0, excludeFiles: [] } },
      candidateTree: draft.candidateTree,
      previewDigest: draft.previewDigest,
      reused: false
    }),
    "「后端接口实现」的候选已换回 Agent 原始内容"
  );
});

test("改动区的已送审标记说明候选里有多少试改", () => {
  assert.equal(draftSubmittedLabel(draft), "已送审 · 含 1 个试改文件，排除 1 个");
  assert.equal(draftSubmittedLabel({ ...draft, excludeFiles: [] }), "已送审 · 含 1 个试改文件");
  assert.equal(draftSubmittedLabel({ ...draft, trialFiles: 0 }), "已送审 · 候选与 Agent 原始改动一致");
  assert.deepEqual(Object.keys(draftOriginLabels), ["agent", "trial", "trial-modified"]);
});

test("mergeDiffTimeline 把试改候选带到受管工作树分组上", () => {
  const tasks = [
    {
      id: "task-draft",
      sessionId: "s1",
      parentTurnId: "turn-2",
      masterHarness: "claude-code",
      workerHarness: "codex",
      role: "后端接口实现",
      taskPrompt: "实现接口",
      mode: "workspace_write",
      modelId: "",
      status: "completed",
      worktreePath: "/wt/task-draft",
      worktreeBranch: "creaone/wt/12345678",
      summary: "完成",
      errorMessage: null,
      files: [
        { filePath: "src/api.ts", isNew: false, isDeleted: false, additions: 10, deletions: 2, diffText: "", reverted: false },
        { filePath: "src/api.test.ts", isNew: true, isDeleted: false, additions: 30, deletions: 0, diffText: "", reverted: false }
      ],
      draft,
      createdAt: "2026-12-04T10:06:00.000Z",
      startedAt: "2026-12-04T10:06:01.000Z",
      finishedAt: "2026-12-04T10:06:10.000Z",
      mergedAt: null
    },
    {
      id: "task-plain",
      sessionId: "s1",
      parentTurnId: "turn-2",
      masterHarness: "claude-code",
      workerHarness: "codex",
      role: "前端页面",
      taskPrompt: "实现页面",
      mode: "workspace_write",
      modelId: "",
      status: "completed",
      worktreePath: "/wt/task-plain",
      worktreeBranch: "creaone/wt/87654321",
      summary: "完成",
      errorMessage: null,
      files: [
        { filePath: "src/page.tsx", isNew: true, isDeleted: false, additions: 8, deletions: 0, diffText: "", reverted: false }
      ],
      createdAt: "2026-12-04T10:07:00.000Z",
      startedAt: "2026-12-04T10:07:01.000Z",
      finishedAt: "2026-12-04T10:07:10.000Z",
      mergedAt: null
    }
  ];
  const { groups } = mergeDiffTimeline([], [], {}, tasks);
  const byTask = Object.fromEntries(groups.map((group) => [group.taskId, group]));
  assert.deepEqual(byTask["task-draft"].taskDraft, draft);
  assert.equal("taskDraft" in byTask["task-plain"], false);
  assert.equal(byTask["task-draft"].taskStatus, "completed");
  assert.deepEqual(byTask["task-draft"].items.map((item) => item.filePath), ["src/api.ts", "src/api.test.ts"]);
});
