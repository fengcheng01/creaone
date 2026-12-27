import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ATTENTION_PREVIEW_LIMIT,
  attentionTargetsForItem,
  attentionTargetSummary,
  countAttentionBuckets,
  createAttentionOrderTracker,
  excludeSessionIds,
  formatAttentionSummary,
  selectPendingAttentionItems,
  taskAttentionBucket,
} from "../src/utils/attentionQueue.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function makeRow(sessionId, status, overrides = {}) {
  return {
    sessionId,
    status,
    approvalIds: [],
    queueCount: 0,
    recoveryCount: 0,
    updatedAt: "2026-12-27T10:00:00.000Z",
    ...overrides,
  };
}

function makeSession(id, title = `会话-${id}`, workspaceName = "空间A") {
  return { id, title, workspaceName, workspaceId: "ws-1", pinned: false };
}

test("待确认列表只收 status === pending，按 sessionId 去重并保留首次等待顺序", () => {
  const sessionsById = new Map([
    ["s1", makeSession("s1", "修复搜索", "前端")],
    ["s2", makeSession("s2", "导出周报", "办公")],
    ["s3", makeSession("s3", "同步变量", "设计")],
    ["s4", makeSession("s4", "整理文档", "办公")],
  ]);
  const tracker = createAttentionOrderTracker();
  const first = selectPendingAttentionItems([
    makeRow("s2", "pending"),
    makeRow("s1", "failed"),
    makeRow("s3", "running"),
    makeRow("s4", "pending", { approvalIds: ["a4"], approvalTargets: [{ approvalId: "a4", label: "执行命令" }] }),
  ], sessionsById, tracker);
  assert.deepEqual(first.map(item => item.session.id), ["s2", "s4"]);

  // 第二次刷新：s2 仍在等待且排在最前，新进入等待的 s1 排在后面，已取消的 s4 移除
  const second = selectPendingAttentionItems([
    makeRow("s1", "pending"),
    makeRow("s2", "pending", { approvalIds: ["a2"], approvalTargets: [{ approvalId: "a2", label: "git push" }] }),
    makeRow("s3", "pending"),
  ], sessionsById, tracker, first);
  assert.deepEqual(second.map(item => item.session.id), ["s2", "s1", "s3"]);

  // 输入行重复同一 sessionId 也只出现一次
  const deduped = selectPendingAttentionItems([
    makeRow("s2", "pending"),
    makeRow("s2", "pending"),
  ], sessionsById, tracker);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].target, undefined);
});

test("多审批目标显示首目标与总数；普通分组在展开待确认时去重、折叠时露回", () => {
  const sessionsById = new Map([["s1", makeSession("s1")]]);
  const [item] = selectPendingAttentionItems([
    makeRow("s1", "pending", {
      approvalIds: ["a1", "a2", "a3"],
      approvalTargets: [{ approvalId: "a1", label: "写入生产配置" }, { approvalId: "a2", label: "重启服务" }],
    }),
  ], sessionsById, createAttentionOrderTracker());
  assert.equal(item.totalTargets, 3);
  assert.equal(attentionTargetSummary(item), "写入生产配置 · 共 3 项");
  assert.equal(ATTENTION_PREVIEW_LIMIT, 3);

  const sessions = [{ id: "s1", pinned: true }, { id: "s2", pinned: false }, { id: "s3", pinned: false }];
  const expandedIds = new Set(["s1"]);
  assert.deepEqual(excludeSessionIds(sessions, expandedIds).map(s => s.id), ["s2", "s3"]);
  assert.deepEqual(excludeSessionIds(sessions, new Set()).map(s => s.id), ["s1", "s2", "s3"]);
});

test("任务中心分类桶互斥且摘要按待确认、待核对、中断、失败排序", () => {
  assert.equal(taskAttentionBucket({ status: "pending", recoveryCount: 1 }), "confirm");
  assert.equal(taskAttentionBucket({ status: "failed", recoveryCount: 1 }), "verify");
  assert.equal(taskAttentionBucket({ status: "interrupted", recoveryCount: 0 }), "interrupted");
  assert.equal(taskAttentionBucket({ status: "failed", recoveryCount: 0 }), "failed");
  assert.equal(taskAttentionBucket({ status: "running", recoveryCount: 0 }), null);

  const counts = countAttentionBuckets([
    { status: "pending", recoveryCount: 0 },
    { status: "pending", recoveryCount: 0 },
    { status: "failed", recoveryCount: 0 },
  ]);
  assert.deepEqual(counts, { pending: 2, failed: 1, verify: 0, interrupted: 0 });
  assert.equal(formatAttentionSummary(counts), "2 待确认 · 1 失败");
  assert.equal(formatAttentionSummary({ pending: 1, verify: 1, interrupted: 1, failed: 1 }), "4 类需处理");
  assert.equal(formatAttentionSummary({ pending: 0, verify: 0, interrupted: 0, failed: 0 }), "");
});

test("侧栏与任务中心源码契约：未同步显示未同步、搜索隐藏分组、复用统一导航", () => {
  const sidebar = read("../src/components/Sidebar.tsx");
  const taskCenter = read("../src/components/TaskCenter.tsx");
  assert.match(sidebar, /query \|\| activityStale \? \[\] : pendingItems\.slice\(0, ATTENTION_PREVIEW_LIMIT\)/u);
  assert.match(sidebar, /query \|\| activityStale/u);
  assert.match(sidebar, /attentionTargetsForItem\(item\)/u);
  assert.match(sidebar, /attention-stale[\s\S]*未同步/u);
  assert.match(sidebar, /excludeSessionIds\(pinnedSessions, attentionIds\)/u);
  assert.match(sidebar, /excludeSessionIds\(unpinnedSessions, attentionIds\)/u);
  assert.match(sidebar, /查看其余 \{pendingItems\.length - ATTENTION_PREVIEW_LIMIT\} 项待确认/u);
  assert.match(taskCenter, /openFilter\("attention"\)/u);
  assert.match(taskCenter, /jumpPending[\s\S]*const specific = specificTarget \?\? item\.target;[\s\S]*enqueueNavigation\(\{[\s\S]*sourceSessionId:[\s\S]*sourceScrollTop:/u);
  assert.match(taskCenter, /<TaskSourceReturn|TaskSourceReturn/u);
});

test("多目标列表合并 approvalTargets 与 approvalIds 去重，保留具体 DAG 节点", () => {
  const targets = attentionTargetsForItem({
    row: {
      sessionId: "s1",
      approvalIds: ["a1", "a2"],
      approvalTargets: [
        { approvalId: "a1", sessionId: "s1", dagRunId: "run-1", dagNodeId: "node-1", label: "确认上线 A" },
      ],
    },
    totalTargets: 2,
  });
  assert.equal(targets.length, 2);
  assert.equal(targets[0].dagRunId, "run-1");
  assert.equal(targets[0].dagNodeId, "node-1");
  assert.equal(targets[1].approvalId, "a2");
});
