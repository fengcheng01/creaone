/**
 * 全局待审批队列、历史僵尸审批自动收敛与 40401 失效处理单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { projectEventsToChatEntries } from "../src/utils/harness.ts";
import {
  approvalButtonLabel,
  collectOrphanPendingApprovals,
  isApprovalExpiredOrNotFoundError,
  isWorkerApproval,
  reconcileChatEntriesWithActiveApprovals,
  reconcileChatEntryApprovalStatus,
  removePendingApproval,
  selectStudioPendingApprovals,
  settleEndedTurnPendingApprovals,
  upsertPendingApproval
} from "../src/utils/approvals.ts";
import { formatResolvedApprovalsSummary, resolveApprovalStatusLabel } from "../src/utils/chatUi.ts";

function makePendingRecord(overrides = {}) {
  return {
    approvalId: "appr-1",
    sessionId: "sess-1",
    turnId: "turn-1",
    callId: "call-1",
    toolName: "run_shell",
    riskLevel: "L3",
    commandOrPath: "npm test",
    title: "允许执行终端命令？",
    detail: "在工作区执行单元测试",
    allowSession: false,
    ...overrides
  };
}

test("历史回放区分审批超时、主动拒绝和中止", () => {
  const reasons = ["timeout", "user_rejected", "cancelled"];
  const events = reasons.flatMap((reason, index) => {
    const pending = makePendingRecord({ approvalId: `approval-${index}` });
    const shared = { role: "system", sessionId: pending.sessionId, createdAt: "2026-12-07T10:00:00.000Z" };
    return [
      { ...shared, id: `req-${index}`, seq: index * 2 + 1, type: "approval_required", payload: pending },
      { ...shared, id: `res-${index}`, seq: index * 2 + 2, type: "approval_resolved",
        payload: { ...pending, decision: "reject", reason } }
    ];
  });
  const approvals = projectEventsToChatEntries(events).flatMap((entry) => entry.approvals);
  assert.deepEqual(approvals.map((card) => card.resolutionReason), reasons);
  assert.deepEqual(approvals.map((card) => resolveApprovalStatusLabel(card.status, card.expired, card.resolutionReason)),
    ["⏱ 审批等待超时", "✕ 已拒绝执行", "审批已取消"]);
  assert.match(formatResolvedApprovalsSummary(approvals), /已拒绝 1.*超时 1.*取消 1/u);
});

test("projectEventsToChatEntries 自动收敛已结束轮次（turn_completed / turn_error）遗留的僵尸 pending 审批", () => {
  const events = [
    // 轮次 1：正常完成，但缺失 approval_resolved（遗留僵尸审批）+ 一条正常已决议审批
    {
      id: "e1",
      sessionId: "s1",
      seq: 1,
      role: "assistant",
      type: "turn_started",
      payload: { turnId: "t1", scene: "coding", modelId: "gpt-4o" },
      createdAt: "2026-12-07T10:00:00.000Z"
    },
    {
      id: "e2",
      sessionId: "s1",
      seq: 2,
      role: "tool",
      type: "approval_required",
      payload: {
        turnId: "t1",
        approvalId: "appr-zombie-1",
        callId: "c1",
        toolName: "run_shell",
        riskLevel: "L3",
        title: "允许执行命令？",
        detail: "",
        commandOrPath: "npm test"
      },
      createdAt: "2026-12-07T10:00:01.000Z"
    },
    {
      id: "e3",
      sessionId: "s1",
      seq: 3,
      role: "tool",
      type: "approval_required",
      payload: {
        turnId: "t1",
        approvalId: "appr-ok-1",
        callId: "c2",
        toolName: "write_file",
        riskLevel: "L2",
        title: "允许写入文件？",
        detail: "",
        commandOrPath: "src/app.ts"
      },
      createdAt: "2026-12-07T10:00:02.000Z"
    },
    {
      id: "e4",
      sessionId: "s1",
      seq: 4,
      role: "tool",
      type: "approval_resolved",
      payload: { turnId: "t1", approvalId: "appr-ok-1", decision: "allow_once" },
      createdAt: "2026-12-07T10:00:03.000Z"
    },
    {
      id: "e5",
      sessionId: "s1",
      seq: 5,
      role: "assistant",
      type: "turn_completed",
      payload: { turnId: "t1", finishReason: "stop" },
      createdAt: "2026-12-07T10:00:04.000Z"
    },
    // 轮次 2：报错结束（turn_error），存在遗留审批
    {
      id: "e6",
      sessionId: "s1",
      seq: 6,
      role: "assistant",
      type: "turn_started",
      payload: { turnId: "t2", scene: "coding" },
      createdAt: "2026-12-07T10:01:00.000Z"
    },
    {
      id: "e7",
      sessionId: "s1",
      seq: 7,
      role: "tool",
      type: "approval_required",
      payload: {
        turnId: "t2",
        approvalId: "appr-zombie-2",
        callId: "c3",
        toolName: "run_shell",
        riskLevel: "L3",
        title: "允许运行脚本？",
        detail: "",
        commandOrPath: "pwsh -Command test"
      },
      createdAt: "2026-12-07T10:01:01.000Z"
    },
    {
      id: "e8",
      sessionId: "s1",
      seq: 8,
      role: "assistant",
      type: "turn_error",
      payload: { turnId: "t2", message: "执行超时" },
      createdAt: "2026-12-07T10:01:02.000Z"
    },
    // 轮次 3：仍在进行中，尚未结束，应保留 pending
    {
      id: "e9",
      sessionId: "s1",
      seq: 9,
      role: "assistant",
      type: "turn_started",
      payload: { turnId: "t3", scene: "coding" },
      createdAt: "2026-12-07T10:02:00.000Z"
    },
    {
      id: "e10",
      sessionId: "s1",
      seq: 10,
      role: "tool",
      type: "approval_required",
      payload: {
        turnId: "t3",
        approvalId: "appr-active-3",
        callId: "c4",
        toolName: "run_shell",
        riskLevel: "L3",
        title: "等待确认",
        detail: "",
        commandOrPath: "git status"
      },
      createdAt: "2026-12-07T10:02:01.000Z"
    }
  ];

  const entries = projectEventsToChatEntries(events);
  assert.equal(entries.length, 3);

  const t1Zombie = entries[0].approvals.find((a) => a.approvalId === "appr-zombie-1");
  const t1Allowed = entries[0].approvals.find((a) => a.approvalId === "appr-ok-1");
  assert.equal(t1Zombie?.status, "reject");
  assert.equal(t1Zombie?.expired, true);
  assert.equal(t1Allowed?.status, "allow_once");
  assert.equal(t1Allowed?.expired, undefined);

  const t2Zombie = entries[1].approvals.find((a) => a.approvalId === "appr-zombie-2");
  assert.equal(t2Zombie?.status, "reject");
  assert.equal(t2Zombie?.expired, true);

  const t3Active = entries[2].approvals.find((a) => a.approvalId === "appr-active-3");
  assert.equal(t3Active?.status, "pending");
});

test("pendingApprovals 增删去重、40401 失效识别与状态收敛", () => {
  const r1 = makePendingRecord({ approvalId: "a1", turnId: "wf-turn" });
  const r2 = makePendingRecord({ approvalId: "a2", turnId: "chat-turn", riskLevel: "L2", allowSession: true });

  let queue = upsertPendingApproval([], r1);
  queue = upsertPendingApproval(queue, r2);
  // 重复写入相同 approvalId 应去重替换而非追加
  queue = upsertPendingApproval(queue, { ...r1, title: "更新后标题" });
  assert.equal(queue.length, 2);
  assert.equal(queue[0].title, "更新后标题");

  queue = removePendingApproval(queue, "a1");
  assert.deepEqual(
    queue.map((item) => item.approvalId),
    ["a2"]
  );

  // 40401 与 HTTP 404 审批失效错误识别
  assert.equal(isApprovalExpiredOrNotFoundError({ code: 40401, message: "审批不存在或已结束", status: 404 }), true);
  assert.equal(isApprovalExpiredOrNotFoundError({ code: 50001, message: "审批已结束", status: 404 }), true);
  assert.equal(isApprovalExpiredOrNotFoundError({ code: 50001, message: "网络超时", status: 500 }), false);
  assert.equal(isApprovalExpiredOrNotFoundError(null), false);

  // 40401 发生时立即将卡片收敛为 reject + expired，移除可点击按钮
  const initialEntries = [
    {
      id: "turn-1",
      role: "assistant",
      turnId: "turn-1",
      content: "",
      toolCalls: [],
      approvals: [
        {
          approvalId: "a-expired",
          callId: "c1",
          toolName: "run_shell",
          riskLevel: "L3",
          title: "允许执行？",
          detail: "",
          commandOrPath: "npm test",
          status: "pending",
          submitting: true
        }
      ]
    }
  ];

  const settled = reconcileChatEntryApprovalStatus(initialEntries, "a-expired", {
    status: "reject",
    submitting: false,
    expired: true
  });
  assert.equal(settled[0].approvals[0].status, "reject");
  assert.equal(settled[0].approvals[0].submitting, false);
  assert.equal(settled[0].approvals[0].expired, true);
  assert.equal(resolveApprovalStatusLabel("reject", true), "⏱ 已失效/已结束");
  assert.equal(resolveApprovalStatusLabel("reject", false), "✕ 已拒绝执行");
});

test("权威活跃列表收敛僵尸卡片、Studio 审批排序与孤立审批提取", () => {
  const entries = [
    {
      id: "turn-chat",
      role: "assistant",
      turnId: "turn-chat",
      content: "",
      toolCalls: [],
      approvals: [
        {
          approvalId: "appr-still-active",
          callId: "c1",
          toolName: "run_shell",
          riskLevel: "L3",
          title: "活跃审批",
          detail: "",
          commandOrPath: "git status",
          status: "pending"
        },
        {
          approvalId: "appr-lost-after-restart",
          callId: "c2",
          toolName: "run_shell",
          riskLevel: "L3",
          title: "重启后已失效的审批",
          detail: "",
          commandOrPath: "npm build",
          status: "pending"
        }
      ]
    }
  ];

  const activeList = [
    makePendingRecord({ approvalId: "appr-still-active", turnId: "turn-chat" }),
    makePendingRecord({ approvalId: "appr-wf-worker", turnId: "turn-wf-1" })
  ];

  const reconciled = reconcileChatEntriesWithActiveApprovals(entries, activeList);
  assert.equal(reconciled[0].approvals[0].status, "pending");
  assert.equal(reconciled[0].approvals[1].status, "reject");
  assert.equal(reconciled[0].approvals[1].expired, true);

  // Studio 中与当前观测流水线 turnId 匹配的审批排在最前
  const studioSorted = selectStudioPendingApprovals(activeList, { turnId: "turn-wf-1" });
  assert.deepEqual(
    studioSorted.map((item) => item.approvalId),
    ["appr-wf-worker", "appr-still-active"]
  );

  // 对话流中仅提取未挂载到任何 chatEntries 的孤立审批（流水线 Worker 审批）
  const orphans = collectOrphanPendingApprovals(activeList, reconciled);
  assert.deepEqual(
    orphans.map((item) => item.approvalId),
    ["appr-wf-worker"]
  );
});

test("同一审批 ID 的 Worker 更新会刷新历史卡片并保留最新申请者", () => {
  const first = makePendingRecord({
    approvalId: "shared",
    applicants: [{ taskId: "w1", role: "后端", cwd: "/repo" }],
  });
  const grouped = makePendingRecord({
    approvalId: "shared",
    applicants: [
      { taskId: "w1", role: "后端", cwd: "/repo" },
      { taskId: "w2", role: "前端", cwd: "/repo" },
    ],
  });
  const shared = { role: "system", sessionId: first.sessionId, createdAt: "2026-12-17T10:00:00.000Z" };
  const entries = projectEventsToChatEntries([
    { ...shared, id: "req-1", seq: 1, type: "approval_required", payload: first },
    { ...shared, id: "req-2", seq: 2, type: "approval_required", payload: grouped },
  ]);
  assert.equal(entries[0].approvals.length, 1);
  assert.deepEqual(entries[0].approvals[0].applicants.map(item => item.taskId), ["w1", "w2"]);

  const reconciled = reconcileChatEntriesWithActiveApprovals(entries, [{
    ...grouped,
    applicants: [{ taskId: "w2", role: "前端", cwd: "/repo" }],
  }]);
  assert.deepEqual(reconciled[0].approvals[0].applicants.map(item => item.taskId), ["w2"]);
});

test("多 Worker 审批按钮明确说明会同时处理全部申请", () => {
  const applicants = [
    { taskId: "w1", role: "后端", cwd: "/repo" },
    { taskId: "w2", role: "前端", cwd: "/repo" },
  ];
  assert.equal(approvalButtonLabel("allow_once", applicants), "同时允许全部（2 项）");
  assert.equal(approvalButtonLabel("reject", applicants), "拒绝全部（2 项）");
  assert.equal(
    approvalButtonLabel("allow_session", applicants, { sessionGrantLabel: "本会话放行该目录" }),
    "本会话放行该目录（同时允许 2 项）",
  );
  assert.equal(approvalButtonLabel("allow_once", applicants.slice(0, 1)), "允许本次");
  assert.equal(approvalButtonLabel("reject", undefined, { budget: true }), "停止任务");
});

test("主 Agent 提前退出：后台 Worker 的审批保持待确认，汇总入口只留给最新一轮", () => {
  const worker = makePendingRecord({
    approvalId: "w-appr",
    turnId: "t1",
    callId: "w1:call-1",
    applicants: [{ taskId: "w1", role: "后端", cwd: "/repo" }]
  });
  const master = makePendingRecord({ approvalId: "m-appr", turnId: "t1", callId: "call-2" });
  const shared = { sessionId: "s1", role: "system" };
  const at = (minute) => `2026-12-22T10:0${minute}:00.000Z`;
  const entries = projectEventsToChatEntries([
    { ...shared, id: "a1", seq: 1, type: "turn_started", role: "assistant", payload: { turnId: "t1" }, createdAt: at(0) },
    { ...shared, id: "a2", seq: 2, type: "approval_required", payload: worker, createdAt: at(0) },
    { ...shared, id: "a3", seq: 3, type: "approval_required", payload: master, createdAt: at(0) },
    {
      ...shared, id: "a4", seq: 4, type: "turn_completed", role: "assistant", createdAt: at(1),
      payload: { turnId: "t1", finishReason: "stop", unfinishedTaskCount: 2, awaitingWorkers: true }
    },
    { ...shared, id: "a5", seq: 5, type: "turn_started", role: "assistant", payload: { turnId: "t2" }, createdAt: at(2) },
    {
      ...shared, id: "a6", seq: 6, type: "turn_completed", role: "assistant", createdAt: at(3),
      payload: { turnId: "t2", finishReason: "stop", unfinishedTaskCount: 1, awaitingWorkers: true }
    }
  ]);
  assert.equal(entries.length, 2);
  const [first, second] = entries;
  // 主 Agent 自己的审批随轮次结束收敛；Worker 审批在服务端仍挂起，保留给用户确认
  assert.equal(first.approvals.find((card) => card.approvalId === "m-appr").expired, true);
  assert.equal(first.approvals.find((card) => card.approvalId === "w-appr").status, "pending");
  // 其后开始了新轮次：旧轮次的待汇总标记失效，只保留最新一轮
  assert.equal(first.awaitingWorkers, false);
  assert.equal(second.awaitingWorkers, true);
  // 再以服务端活跃集合核对：仍挂起的恢复可操作，已不在挂起集合的收敛为失效
  const [active] = reconcileChatEntriesWithActiveApprovals([first], [worker]);
  assert.equal(active.approvals.find((card) => card.approvalId === "w-appr").status, "pending");
  const [dropped] = reconcileChatEntriesWithActiveApprovals([first], []);
  assert.equal(dropped.approvals.find((card) => card.approvalId === "w-appr").expired, true);

  assert.equal(isWorkerApproval(worker), true);
  assert.equal(isWorkerApproval(master), false);
  assert.equal(isWorkerApproval({ callId: "w1:call-1" }, new Set(["w1"])), true);
  assert.equal(isWorkerApproval({ callId: "call-1" }, new Set(["w1"])), false);
  assert.equal(isWorkerApproval({ callId: "w1:call-1" }, new Set()), false);
});

test("主轮结束时收敛会话级待审批列表：提前退出时保留同轮 Worker 审批与其他轮次审批，正常收口才清除", () => {
  const workerOfTurn = (approvalId, turnId) => makePendingRecord({
    approvalId, turnId, callId: turnId + "-w1:call-1",
    applicants: [{ taskId: turnId + "-w1", role: "后端", cwd: "/repo" }]
  });
  const masterOfTurn = (approvalId, turnId) => makePendingRecord({ approvalId, turnId, callId: turnId + "-call-9" });
  const list = [
    workerOfTurn("t1-worker", "t1"),
    masterOfTurn("t1-master", "t1"),
    workerOfTurn("t0-worker", "t0"),
    masterOfTurn("t0-master", "t0")
  ];
  // 主 Agent 提前退出（t1）：同轮 Worker 的审批在服务端仍挂起，必须保留；同轮主 Agent 的审批清除；其他轮次一律不动。
  assert.deepEqual(
    settleEndedTurnPendingApprovals(list, "t1", true).map((item) => item.approvalId),
    ["t1-worker", "t0-worker", "t0-master"]
  );
  // 主 Agent 自己等到 Worker 落定后才结束：本轮所有审批随轮次结束清除，其他轮次仍不动。
  assert.deepEqual(
    settleEndedTurnPendingApprovals(list, "t1", false).map((item) => item.approvalId),
    ["t0-worker", "t0-master"]
  );
  // 其他轮次结束不影响 t1 的审批。
  assert.deepEqual(
    settleEndedTurnPendingApprovals(list, "t0", false).map((item) => item.approvalId),
    ["t1-worker", "t1-master"]
  );
});

test("重连回归：按落库事件回放 turn_completed 后，仍挂起的 Worker 审批在卡片与待审批列表里都保留", () => {
  const worker = makePendingRecord({
    approvalId: "w-appr", turnId: "t1", callId: "w1:call-1",
    applicants: [{ taskId: "w1", role: "后端", cwd: "/repo" }]
  });
  const master = makePendingRecord({ approvalId: "m-appr", turnId: "t1", callId: "call-2" });
  const completed = { turnId: "t1", finishReason: "stop", unfinishedTaskCount: 1, awaitingWorkers: true };
  const shared = { sessionId: "s1", role: "system" };
  const at = "2026-12-22T10:00:00.000Z";
  // 重连：服务端当前挂起集合先到，随后回放落库事件（含带 awaitingWorkers 的 turn_completed）。
  const serverPending = [worker, master];
  const [entry] = projectEventsToChatEntries([
    { ...shared, id: "a1", seq: 1, type: "turn_started", role: "assistant", payload: { turnId: "t1" }, createdAt: at },
    { ...shared, id: "a2", seq: 2, type: "approval_required", payload: worker, createdAt: at },
    { ...shared, id: "a3", seq: 3, type: "approval_required", payload: master, createdAt: at },
    { ...shared, id: "a4", seq: 4, type: "turn_completed", role: "assistant", payload: completed, createdAt: at }
  ]);
  assert.equal(entry.awaitingWorkers, true);
  assert.equal(entry.approvals.find((card) => card.approvalId === "w-appr").status, "pending");
  assert.equal(entry.approvals.find((card) => card.approvalId === "m-appr").expired, true);
  // 回放走到轮次结束处理时，待审批列表按同一口径收敛：Worker 审批不被这一步清掉。
  const retained = settleEndedTurnPendingApprovals(serverPending, completed.turnId, completed.awaitingWorkers === true);
  assert.deepEqual(retained.map((item) => item.approvalId), ["w-appr"]);
  // 以服务端当前挂起集合核对：Worker 审批仍可操作。
  const [active] = reconcileChatEntriesWithActiveApprovals([entry], retained);
  assert.equal(active.approvals.find((card) => card.approvalId === "w-appr").status, "pending");
  // Worker 自己的审批被用户处理后，审批 resolutions 事件回放把卡片收敛，不再残留待确认。
  const [resolved] = reconcileChatEntriesWithActiveApprovals([active], []);
  assert.equal(resolved.approvals.find((card) => card.approvalId === "w-appr").expired, true);
});
