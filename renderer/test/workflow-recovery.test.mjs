import assert from "node:assert/strict";
import test from "node:test";
import {
  WORKFLOW_INTERRUPTED_MESSAGE,
  workflowRecoveryDecisionLabel,
  workflowRecoveryHistoryMarkdown,
  workflowRecoveryOutcomeLabel,
  workflowRecoveryPlan,
  workflowRunInterrupted
} from "../../common/workflow-recovery.ts";

function sampleRun(overrides = {}) {
  return {
    id: "run-recovery",
    sessionId: "sess-1",
    workspaceId: "ws-1",
    turnId: "turn-1",
    mode: "full",
    prompt: "完成功能",
    status: "cancelled",
    currentPhase: "implementing",
    round: 0,
    maxRounds: 2,
    profileSnapshot: {
      presetId: "test",
      roles: {},
      requirePlanApproval: true,
      useWorktreeForParallel: false,
      maxReviewRounds: 2,
      haltOnContractConflict: true,
      haltOnRepeatedError: true,
      injectIntoMasterPrompt: false
    },
    specMd: "# 规格书\n需求",
    tasksMd: "# 任务拆解\n任务",
    reviews: [],
    stages: [],
    finalReportMd: "",
    haltReason: null,
    checkpointIds: [],
    errorMessage: WORKFLOW_INTERRUPTED_MESSAGE,
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:01:00.000Z",
    ...overrides
  };
}

const stage = overrides => ({
  id: "stage-" + Math.random().toString(16).slice(2),
  phase: "implementing",
  role: "frontend",
  round: 0,
  harnessId: "creaone-native",
  modelId: "primary",
  status: "completed",
  summary: "已完成",
  reuseEvidence: {
    version: 1,
    inputDigest: "a".repeat(64),
    inputContextDigest: "d".repeat(64),
    contractDigest: "b".repeat(64),
    upstream: [],
    productDigest: "c".repeat(64),
    capturedAt: "2026-12-15T10:00:00.000Z"
  },
  ...overrides
});

test("仅将运行时退出的取消运行识别为可恢复中断", () => {
  assert.equal(workflowRunInterrupted(sampleRun()), true);
  assert.equal(workflowRunInterrupted(sampleRun({ errorMessage: null })), false);
  assert.equal(workflowRecoveryPlan(sampleRun({ status: "completed", errorMessage: null })), null);
});

test("规划产物缺失时推荐重新规划，等待确认时保留规划并要求重新批准", () => {
  const missing = workflowRecoveryPlan(sampleRun({
    currentPhase: "planning", specMd: "", tasksMd: "", stages: []
  }));
  assert.equal(missing.action, "plan");
  assert.equal(missing.artifacts.spec, false);
  assert.ok(missing.pending.some(item => item.id === "planning"));

  const approval = workflowRecoveryPlan(sampleRun({
    currentPhase: "awaiting_approval", stages: [stage({ phase: "planning", role: "planner" })]
  }));
  assert.equal(approval.action, "approval");
  assert.ok(approval.completed.some(item => item.id === "planning"));
  assert.ok(approval.pending.some(item => item.id === "approval"));
  assert.match(approval.warnings.join("\n"), /重新显示确认门禁/u);
});

test("实现中断区分已落盘角色与未完成角色，并汇总产物和检查点", () => {
  const plan = workflowRecoveryPlan(sampleRun({
    checkpointIds: ["abcdef1234567890"],
    stages: [
      stage({ phase: "planning", role: "planner" }),
      stage({ role: "frontend", files: [{ filePath: "frontend.tsx", additions: 4, deletions: 1 }], changeApplied: true })
    ]
  }));
  assert.equal(plan.action, "implement");
  assert.ok(plan.completed.some(item => item.id === "implementing-frontend"));
  assert.ok(plan.pending.some(item => item.id === "implementing-backend"));
  assert.deepEqual(plan.artifacts.files, ["frontend.tsx"]);
  assert.deepEqual(plan.artifacts.checkpoints, ["abcdef1234567890"]);
});

test("隔离工作树未确认合入的阶段不会误报为已落盘", () => {
  const plan = workflowRecoveryPlan(sampleRun({
    profileSnapshot: {
      ...sampleRun().profileSnapshot,
      useWorktreeForParallel: true
    },
    stages: [stage({
      role: "frontend",
      files: [{ filePath: "frontend.tsx", additions: 2, deletions: 0 }]
    })]
  }));
  assert.equal(plan.action, "implement");
  assert.ok(plan.pending.some(item => item.id === "implementing-frontend"));
  assert.equal(plan.artifacts.files.length, 0);
  assert.match(plan.warnings.join("\n"), /隔离工作树/u);
});

test("返工中断仅补未完成责任端", () => {
  const plan = workflowRecoveryPlan(sampleRun({
    currentPhase: "fixing",
    round: 1,
    reviews: [{
      round: 1,
      passed: false,
      summary: "两端待修复",
      issues: [
        { id: "f", severity: "major", owner: "frontend", summary: "前端问题" },
        { id: "b", severity: "major", owner: "backend", summary: "后端问题" }
      ],
      finishedAt: "2026-12-15T10:02:00.000Z"
    }],
    stages: [
      stage({ phase: "fixing", role: "frontend", round: 1, changeApplied: true,
        files: [{ filePath: "frontend.tsx", additions: 1, deletions: 0 }] })
    ]
  }));
  assert.equal(plan.action, "fix");
  assert.ok(plan.completed.some(item => item.id === "fixing-1-frontend"));
  assert.ok(plan.pending.some(item => item.id === "fixing-1-backend"));
});

test("审测中断复用已完成专项，只列出剩余专项与综合审测", () => {
  const plan = workflowRecoveryPlan(sampleRun({
    currentPhase: "reviewing",
    round: 1,
    graphSnapshot: {
      id: "graph",
      name: "测试图",
      description: "",
      builtin: false,
      updatedAt: "2026-12-15T09:00:00.000Z",
      execution: { maxRevisions: 1 },
      nodes: [
        { id: "check-doc", role: "custom", title: "文档检查" },
        { id: "n-review", role: "reviewer", title: "综合审测" }
      ],
      edges: []
    },
    stages: [
      stage({ phase: "reviewing", role: "reviewer", round: 1, nodeId: "check-doc",
        reviewResult: { passed: true, summary: "文档通过", issues: [] }, changeApplied: undefined })
    ]
  }));
  assert.equal(plan.action, "review");
  assert.ok(plan.completed.some(item => item.id === "1-check-doc"));
  assert.ok(plan.pending.some(item => item.id === "1-n-review"));
});

test("末轮问题或停止策略生效时结算原有结论，不虚构新一轮返工", () => {
  const finalRound = workflowRecoveryPlan(sampleRun({
    currentPhase: "reviewing",
    round: 1,
    maxRounds: 1,
    reviews: [{
      round: 1,
      passed: false,
      summary: "后端问题",
      issues: [{ id: "b", severity: "major", owner: "backend", summary: "缺少校验" }],
      finishedAt: "2026-12-15T10:02:00.000Z"
    }]
  }));
  assert.equal(finalRound.action, "settle");
  assert.ok(finalRound.pending.some(item => item.id === "settle-1"));
  assert.equal(finalRound.pending.some(item => item.id.startsWith("fixing-")), false);
  assert.match(finalRound.pending.find(item => item.id === "settle-1").detail, /审测上限/u);

  const contract = workflowRecoveryPlan(sampleRun({
    currentPhase: "reviewing",
    round: 1,
    maxRounds: 3,
    reviews: [{
      round: 1,
      passed: false,
      summary: "契约冲突",
      issues: [{ id: "c", severity: "blocker", owner: "contract", summary: "接口约定冲突" }],
      finishedAt: "2026-12-15T10:02:00.000Z"
    }]
  }));
  assert.equal(contract.action, "settle");
  assert.match(contract.pending.find(item => item.id === "settle-1").detail, /契约冲突/u);
  assert.equal(contract.pending.some(item => item.id.startsWith("fixing-")), false);
});

test("下一轮审测已开始时不再回看上一轮返工", () => {
  const plan = workflowRecoveryPlan(sampleRun({
    currentPhase: "reviewing",
    round: 2,
    maxRounds: 3,
    reviews: [{
      round: 1,
      passed: false,
      summary: "后端问题",
      issues: [{ id: "b", severity: "major", owner: "backend", summary: "缺少校验" }],
      finishedAt: "2026-12-15T10:02:00.000Z"
    }],
    stages: [
      stage({ phase: "reviewing", role: "reviewer", round: 1, nodeId: "n-review" })
    ]
  }));
  assert.equal(plan.action, "review");
  assert.equal(plan.pending.some(item => item.id.startsWith("fixing-")), false);
  assert.ok(plan.pending.some(item => item.id.startsWith("2-")));
});

test("恢复清单会提示审测结论的工作区新鲜度边界", () => {
  const verified = workflowRecoveryPlan(sampleRun({
    mode: "review_only",
    currentPhase: "reviewing",
    round: 1,
    maxRounds: 1,
    reviews: [{
      round: 1,
      passed: true,
      summary: "通过",
      issues: [],
      workspaceFingerprint: { digest: "a".repeat(64), files: 2, bytes: 120 },
      finishedAt: "2026-12-15T10:02:00.000Z"
    }]
  }));
  assert.match(verified.warnings.join("\n"), /核对工作区摘要/u);
  assert.match(verified.pending.find(item => item.id === "settle-1").detail, /未变化就复用结论/u);
  assert.match(verified.completed.find(item => item.id === "1-reviewer").detail, /恢复时复核工作区/u);

  const legacy = workflowRecoveryPlan(sampleRun({
    mode: "review_only",
    currentPhase: "reviewing",
    round: 1,
    maxRounds: 1,
    reviews: [{
      round: 1,
      passed: true,
      summary: "通过",
      issues: [],
      finishedAt: "2026-12-15T10:02:00.000Z"
    }]
  }));
  assert.match(legacy.warnings.join("\n"), /缺少工作区摘要/u);
  assert.match(legacy.pending.find(item => item.id === "settle-1").detail, /先重新只读审测/u);
});

test("恢复记录可导出每次复用的阶段、重跑原因与最终结果", () => {
  const record = {
    id: "recovery-1",
    startedAt: "2026-12-15T11:00:00.000Z",
    finishedAt: "2026-12-15T11:01:00.000Z",
    sourcePhase: "reviewing",
    sourcePhaseLabel: "只读审测",
    action: "settle",
    actionLabel: "结算审测结果",
    summary: "上次运行在「只读审测」阶段中断，已保留 2 项进度。",
    warnings: ["第 1 轮审测会先核对工作区摘要。"],
    checks: [
      { id: "check-1", kind: "review", label: "第 1 轮审测", decision: "rerun", detail: "审测后工作区已变化" },
      { id: "check-2", kind: "implement", label: "前端实现", decision: "reused", detail: "文件摘要一致" }
    ],
    outcome: "completed"
  };
  const run = sampleRun({ recoveryRecords: [record] });
  const markdown = workflowRecoveryHistoryMarkdown(run);
  assert.match(markdown, /## 恢复记录/u);
  assert.match(markdown, /结算审测结果/u);
  assert.match(markdown, /重新执行 · 第 1 轮审测：审测后工作区已变化/u);
  assert.match(markdown, /复用 · 前端实现：文件摘要一致/u);
  assert.match(markdown, /提示：第 1 轮审测会先核对工作区摘要/u);
  assert.equal(workflowRecoveryOutcomeLabel(record), "已完成");
  assert.equal(workflowRecoveryOutcomeLabel({ ...record, outcome: "interrupted" }), "再次中断");
  assert.equal(workflowRecoveryDecisionLabel("approval"), "重新确认");
  assert.equal(workflowRecoveryHistoryMarkdown(sampleRun()), "");
});
