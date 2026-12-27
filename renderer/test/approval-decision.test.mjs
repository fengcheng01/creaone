import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  clampApprovalIndex,
  collectDockApprovals,
  isUncertainApprovalSubmitError,
} from "../src/utils/approvalDecision.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function record(approvalId, overrides = {}) {
  return {
    approvalId,
    sessionId: "s1",
    turnId: "t1",
    callId: `call-${approvalId}`,
    toolName: "run_shell",
    riskLevel: "L2",
    title: "执行命令",
    detail: "详情",
    commandOrPath: "npm test",
    allowSession: true,
    ...overrides,
  };
}

test("collectDockApprovals 只取权威挂起列表并按 approvalId 去重、附带提交态", () => {
  const items = collectDockApprovals([
    record("a1", { applicants: [{ taskId: "t", role: "A" }, { taskId: "u", role: "B" }] }),
    record("a1", { title: "更新后的标题" }),
    record("a2", { riskLevel: "L3" }),
  ], { a2: true });
  assert.equal(items.length, 2);
  assert.equal(items[0].approvalId, "a1");
  assert.equal(items[0].title, "更新后的标题");
  assert.equal(items[0].submitting, false);
  assert.equal(items[1].submitting, true);
  assert.equal(items[1].status, "pending");
  assert.deepEqual(collectDockApprovals([], {}), []);
});

test("结果未知错误分类：40401 走失效收敛，4xx 明确拒绝不锁死，网络/超时/5xx/未知异常需核对", () => {
  assert.equal(isUncertainApprovalSubmitError({ status: 0, message: "network down" }), true);
  assert.equal(isUncertainApprovalSubmitError(new Error("fetch failed")), true);
  assert.equal(isUncertainApprovalSubmitError("unknown"), true);
  assert.equal(isUncertainApprovalSubmitError({ status: 500, code: 50000 }), true);
  assert.equal(isUncertainApprovalSubmitError({ status: 502 }), true);
  assert.equal(isUncertainApprovalSubmitError({ status: 408 }), true);
  assert.equal(isUncertainApprovalSubmitError({ status: 504, code: 50401 }), true);
  assert.equal(isUncertainApprovalSubmitError({ status: 400, code: 40001 }), false);
  assert.equal(isUncertainApprovalSubmitError({ status: 403, code: 40300 }), false);
  assert.equal(isUncertainApprovalSubmitError({ status: 404, code: 40401 }), false);
  assert.equal(isUncertainApprovalSubmitError({ status: 404 }), false);
});

test("clampApprovalIndex 保持索引在有效范围", () => {
  assert.equal(clampApprovalIndex(3, 0), 0);
  assert.equal(clampApprovalIndex(5, 3), 2);
  assert.equal(clampApprovalIndex(-2, 3), 0);
  assert.equal(clampApprovalIndex(1, 3), 1);
});

test("源码契约：同一审批只有底部一张交互卡，历史锚点和任务详情只读，Enter 不提交", () => {
  const chatStage = read("../src/components/ChatStage.tsx");
  const cards = read("../src/components/chat/ChatMessageCards.tsx");
  const agentTasks = read("../src/components/chat/AgentTasks.tsx");
  const store = read("../src/stores/workbench.tsx");

  // ChatStage 只在底部停靠区渲染一次 <PendingApprovalCard
  const cardUsages = chatStage.match(/<PendingApprovalCard\b/gu) ?? [];
  assert.equal(cardUsages.length, 1);
  assert.match(chatStage, /collectDockApprovals\(pendingApprovals, resolvingApprovalIds\)/u);
  assert.doesNotMatch(chatStage, /pending-jump/u);
  assert.match(chatStage, /<ApprovalHistoryAnchor/u);
  assert.match(chatStage, /<TaskSourceReturn sessionId=\{activeSession\?\.id\} \/>/u);

  // AssistantMessageCard 不再渲染可提交卡
  const assistantStart = cards.indexOf("export const AssistantMessageCard");
  assert.ok(assistantStart > 0);
  assert.doesNotMatch(cards.slice(assistantStart), /<PendingApprovalCard\b/u);
  assert.match(cards, /if \(e\.key === "Enter"\) \{\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);/u);
  assert.match(agentTasks, /前往底部确认/u);
  assert.doesNotMatch(agentTasks, /approvalButtonLabel/u);

  // workbench：结果未知不立即解锁，40401 解锁并标记过期，同步 ref 防同帧双击
  assert.match(store, /if \(!markApprovalResolving\(approvalId, true\)\) return null;/u);
  assert.match(store, /else if \(isUncertainApprovalSubmitError\(err\)\) \{[\s\S]*?scheduleApprovalResync\(originSessionId, \{ immediate: true, resetBudget: true \}\);[\s\S]*?return null;/u);
  assert.match(store, /else if \(isUncertainApprovalSubmitError\(err\)\) \{[\s\S]*?beginLoad\(originSessionId, \{ forceLoading: true \}\);\s*setApprovalLoadState\("loading"\);[\s\S]*?scheduleApprovalResync\(originSessionId, \{ immediate: true, resetBudget: true \}\);/u);
  assert.match(store, /isApprovalExpiredOrNotFoundError\(err\)[\s\S]*?expired: true[\s\S]*?markApprovalResolving\(approvalId, false\);[\s\S]*?return "expired";/u);
  // 待审批时发送、排队、引导入口实际禁用，store 层 sendMessage/sendGuidance 也拦截 pendingApprovalsRef
  assert.match(chatStage, /composerDraftOnly \|\|[\s\S]*?sending/u);
  assert.match(chatStage, /if \(runtimeStatus !== "online" \|\| sessionInteractionBlocked \|\| composerDraftOnly\) return;/u);
  assert.match(store, /if \(pendingApprovalsRef\.current\.length > 0\) \{[\s\S]*?restoreTextIfNeeded\(initialDraftKey\);\s*return false;/u);
});
