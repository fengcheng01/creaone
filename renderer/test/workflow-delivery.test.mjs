import assert from "node:assert/strict";
import test from "node:test";
import {
  diagnoseWorkflowRun,
  workflowRunAuditMarkdown
} from "../../common/workflow-diagnosis.ts";
import {
  workflowDeliveryMarkdown,
  workflowDeliveryEvidence,
  workflowRoleEvidence
} from "../../common/workflow-delivery.ts";

const graph = {
  nodes: [
    { id: "planner-node", role: "planner" },
    { id: "frontend-node", role: "frontend" },
    { id: "backend-node", role: "backend" },
    { id: "reviewer-node", role: "reviewer" }
  ]
};

const approved = {
  version: 1,
  approvedAt: "2026-12-17T08:00:00.000Z",
  digest: "abcdef0123456789"
};

function implementation(role, overrides = {}) {
  return {
    id: `${role}-stage`,
    phase: "implementing",
    role,
    round: 1,
    harnessId: "creaone-native",
    modelId: "primary",
    status: "completed",
    summary: `${role} 实现完成`,
    files: [{ filePath: `${role}.txt`, additions: 2, deletions: 0 }],
    changeApplied: true,
    nodeId: `${role}-node`,
    finishedAt: "2026-12-17T08:05:00.000Z",
    ...overrides
  };
}

function passedReview(overrides = {}) {
  return {
    round: 1,
    planVersion: 1,
    passed: true,
    summary: "当前改动通过审测",
    issues: [],
    workspaceVerification: { status: "consistent", scope: "workspace", files: 2, bytes: 20 },
    finishedAt: "2026-12-17T08:10:00.000Z",
    ...overrides
  };
}

function sampleRun(overrides = {}) {
  return {
    id: "run",
    mode: "full",
    status: "completed",
    planVersion: 1,
    planApproval: approved,
    profileSnapshot: { requirePlanApproval: true },
    graphSnapshot: graph,
    stages: [
      implementation("frontend"),
      implementation("backend")
    ],
    reviews: [passedReview()],
    ...overrides
  };
}

test("交付依据在计划、角色和当前审测均可对应时显示齐全", () => {
  const evidence = workflowDeliveryEvidence(sampleRun());
  assert.equal(evidence.state, "ready");
  assert.equal(evidence.plan.state, "approved");
  assert.equal(evidence.review.state, "passed");
  assert.deepEqual(evidence.roles.map(role => role.state), ["delivered", "delivered"]);
  assert.deepEqual(evidence.blockers, []);
  assert.deepEqual(evidence.unmerged, []);
});

test("必要角色没有落盘时，只接受当前计划之后明确的无需变更复核", () => {
  const review = passedReview({
    roleReviews: [{
      role: "frontend",
      decision: "no_change_required",
      reason: "现有接口已完整覆盖需求"
    }]
  });
  const run = sampleRun({
    stages: [implementation("backend")],
    reviews: [review]
  });
  const roles = workflowRoleEvidence(run);
  assert.equal(roles.find(role => role.role === "frontend")?.state, "reviewed-no-change");
  assert.match(roles.find(role => role.role === "frontend")?.reason ?? "", /现有接口/u);
  assert.equal(workflowDeliveryEvidence(run).state, "ready");
});

test("规划更新、旧审测和未合入工作树都会列为交付缺口", () => {
  const run = sampleRun({
    status: "halted",
    planVersion: 2,
    stages: [
      implementation("frontend", {
        files: [{ filePath: "frontend.txt", additions: 3, deletions: 1 }],
        changeApplied: false
      }),
      implementation("backend", { changeApplied: true })
    ],
    reviews: [passedReview({ planVersion: 1 })]
  });
  const evidence = workflowDeliveryEvidence(run);
  assert.equal(evidence.state, "blocked");
  assert.equal(evidence.plan.state, "pending");
  assert.equal(evidence.review.state, "stale-plan");
  assert.equal(evidence.roles.find(role => role.role === "frontend")?.state, "unresolved");
  assert.equal(evidence.unmerged.length, 1);
  assert.match(evidence.unmerged[0].summary, /尚未合入|隔离工作树/u);
  assert.ok(evidence.blockers.some(blocker => blocker.includes("当前计划的批准已失效")));
});

test("运行仍进行时展示形成中的依据，不提前标记为不可交付", () => {
  const run = sampleRun({
    status: "implementing",
    stages: [
      implementation("frontend", {
        status: "running",
        finishedAt: undefined,
        files: [],
        changeApplied: undefined
      })
    ],
    reviews: []
  });
  const evidence = workflowDeliveryEvidence(run);
  assert.equal(evidence.state, "in-progress");
  assert.equal(evidence.roles.find(role => role.role === "frontend")?.state, "running");
  assert.equal(evidence.review.state, "missing");
  assert.match(evidence.summary, /运行结束后会再次核对/u);
});

test("运行诊断和 Markdown 导出沿用同一份交付核对结果", () => {
  const run = sampleRun();
  const evidence = workflowDeliveryEvidence(run);
  const diagnosis = diagnoseWorkflowRun(run);
  assert.deepEqual(diagnosis.delivery, evidence);

  const section = workflowDeliveryMarkdown(evidence);
  assert.match(section, /### 交付核对[\s\S]*- 状态：交付依据齐全/u);
  assert.match(section, /### 交付核对[\s\S]*\| 前端 \| 已交付 \|[\s\S]*\| 后端 \| 已交付 \|/u);

  const exported = workflowRunAuditMarkdown(run);
  assert.match(exported, /## 运行诊断[\s\S]*### 交付核对[\s\S]*- 状态：交付依据齐全/u);
  assert.match(exported, /- 有效审测：当前版本审测通过 · 第 1 轮 · 计划 v1/u);
});

test("导出保留计划、审测、未合入改动和缺口的具体原因", () => {
  const run = sampleRun({
    status: "halted",
    planVersion: 2,
    stages: [
      implementation("frontend", {
        files: [{ filePath: "frontend.txt", additions: 3, deletions: 1 }],
        changeApplied: false,
        summary: "前端 | 待手工合入"
      }),
      implementation("backend", { changeApplied: true })
    ],
    reviews: [passedReview({ planVersion: 1 })]
  });
  const markdown = workflowRunAuditMarkdown(run);
  assert.match(markdown, /### 交付核对[\s\S]*- 状态：有缺口/u);
  assert.match(markdown, /- 实施计划：当前计划的批准已失效/u);
  assert.match(markdown, /- 有效审测：结论属于旧版计划 · 第 1 轮 · 计划 v1/u);
  assert.match(markdown, /#### 尚未合入的改动[\s\S]*前端：1 个文件 · 前端 \| 待手工合入/u);
  assert.match(markdown, /#### 交付缺口[\s\S]*- 当前计划的批准已失效/u);
});
