import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findTurnTablePreviewIndex, selectDiffFocusGroups, summarizeTurnEvidence } from "../src/utils/turnEvidence.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function group(turnId, source, items, key = `${source}:${turnId}`, taskStatus = source === "worktree_task" ? "completed" : undefined) {
  return { key, turnId, source, items, hasActive: items.some(i => !i.reverted), taskStatus };
}
function item(filePath, additions, deletions, reverted = false) {
  return { filePath, additions, deletions, reverted };
}

test("本轮变更只统计当前 turnId 的未撤销主工作区文件，Worktree 独立标注，同文件不重复计数", () => {
  const groups = [
    group("t2", "git_checkpoint", [item("src/search.ts", 99, 2)]),
    group("t1", "git_checkpoint", [
      item("src/search.ts", 12, 3),
      item("src/index.ts", 4, 1, true), // 已撤销不计入
    ]),
    group("t1", "file_snapshot", [item("src/search.ts", 12, 3)]), // 同路径快照重复组
    group("t1", "worktree_task", [item("src/worker.ts", 30, 5)]),
  ];
  const s = summarizeTurnEvidence("t1", groups, ["t1", "t1", "t2"]);
  assert.equal(s.diffFileCount, 1);
  assert.equal(s.mainGroupCount, 2);
  assert.equal(s.mainRecordCount, 2);
  assert.equal(s.additions, 12);
  assert.equal(s.deletions, 3);
  assert.equal(s.worktreeFileCount, 1);
  assert.equal(s.tableCount, 2);
  assert.equal(s.hasMainDiff, true);
});

test("缺失对应轮次变更记录时不回退到最新一组；无变更但本轮有表格也能打开预览", () => {
  const groups = [group("t-latest", "git_checkpoint", [item("src/new.ts", 50, 0)])];
  const missing = summarizeTurnEvidence("t-missing", groups, []);
  assert.equal(missing.diffFileCount, 0);
  assert.equal(missing.hasMainDiff, false);
  assert.equal(summarizeTurnEvidence(undefined, groups).diffFileCount, 0);

  assert.equal(findTurnTablePreviewIndex(["e0", "e1"], ["t0", "t1"], "t1", [{ eventId: "e0" }, { eventId: "e1" }]), 1);
  assert.equal(findTurnTablePreviewIndex([undefined, "e1"], ["t0", "t1"], "t1", [{ eventId: "e0" }, { eventId: "e1" }]), 1);
  assert.equal(findTurnTablePreviewIndex([undefined], ["t0"], "t-missing"), -1);
});

test("隔离 Worktree 证据入口携带 source 与 groupKey 精确匹配对应 worktree_task 组", () => {
  const groups = [
    group("t1", "git_checkpoint", [item("src/main.ts", 5, 1)], "cp:1"),
    group("t1", "worktree_task", [item("src/task-a.ts", 10, 2)], "wt:task-a", "completed"),
    group("t1", "worktree_task", [item("src/task-b.ts", 20, 3)], "wt:task-b", "completed"),
    group("t1", "worktree_task", [item("src/merged.ts", 8, 1)], "wt:task-c", "merged"),
    group("t1", "worktree_task", [item("src/discarded.ts", 8, 1)], "wt:task-d", "discarded"),
  ];
  const summary = summarizeTurnEvidence("t1", groups);
  // 只统计尚未合入（completed）的隔离 Worktree，合并/丢弃的不重复提示
  assert.equal(summary.diffFileCount, 1);
  assert.equal(summary.worktreeFileCount, 2);
  assert.deepEqual(summary.worktreeGroups.map(w => w.key), ["wt:task-a", "wt:task-b"]);

  // 点普通变更只定位非 Worktree 组
  const mainMatch = selectDiffFocusGroups(groups, { turnId: "t1", source: "main" });
  assert.deepEqual(mainMatch.map(g => g.key), ["cp:1"]);
  // 点第二个隔离 Worktree 精确定位到 wt:task-b，而不是非 Worktree 组或另一任务组
  const wtMatch = selectDiffFocusGroups(groups, { turnId: "t1", source: "worktree", groupKey: "wt:task-b" });
  assert.deepEqual(wtMatch.map(g => g.key), ["wt:task-b"]);
  // 找不到精确组时返回空，不回退到最新一组
  assert.deepEqual(selectDiffFocusGroups(groups, { turnId: "t1", source: "worktree", groupKey: "wt:missing" }), []);
  assert.deepEqual(selectDiffFocusGroups(groups, { turnId: "t-missing", source: "main" }), []);
});

test("源码契约：右面板定位不自动选最新组、不清空表格筛选，workbench 只展开右栏", () => {
  const rightPanel = read("../src/components/RightPanel.tsx");
  const workbench = read("../src/stores/workbench.tsx");
  const cards = read("../src/components/chat/ChatMessageCards.tsx");
  assert.match(rightPanel, /selectDiffFocusGroups\(diffTimeline\.groups, diffFocusRequest\)/u);
  assert.doesNotMatch(rightPanel.slice(rightPanel.indexOf("// 消费本轮表格定位请求"), rightPanel.indexOf("// 消费本轮表格定位请求") + 900), /setTableSearch\(""\)|setSortState\(null\)/u);
  assert.match(workbench, /const openTurnDiff = useCallback\(\(turnId: string, options\?:[\s\S]*?\) => \{[\s\S]*?setRightCollapsed\(false\)/u);
  assert.match(cards, /onOpenTurnDiff\?\.\(entry\.turnId!, \{ source: "worktree", groupKey: wt\.key \}\)/u);
  assert.match(cards, /文件（未并入主目录）/u);
  assert.match(cards, /本轮变更 · \{turnEvidence\.summary\.diffFileCount\} 个文件/u);
});
