import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  diagnoseWorkflowRun,
  workflowRunAuditMarkdown
} from "../../common/workflow-diagnosis.ts";
import {
  workflowAcceptanceEvidence,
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
    reuseEvidence: {
      version: 1,
      inputDigest: "a".repeat(64),
      inputContextDigest: "d".repeat(64),
      contractDigest: "b".repeat(64),
      upstream: [],
      productDigest: "c".repeat(64),
      capturedAt: "2026-12-17T08:05:00.000Z"
    },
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

test("后端返工后，旧的前端无需变更复核失效，本轮回核后才能交付", () => {
  const firstReview = passedReview({
    passed: false,
    summary: "后端接口需要修改",
    issues: [{ id: "api", severity: "major", owner: "backend", summary: "接口不兼容" }],
    finishedAt: "2026-12-17T08:07:00.000Z",
    roleReviews: [{
      role: "frontend",
      decision: "no_change_required",
      reason: "第一版接口与现有前端兼容"
    }]
  });
  const backendRework = implementation("backend", {
    id: "backend-rework",
    phase: "fixing",
    round: 2,
    summary: "后端按审测意见修改接口",
    finishedAt: "2026-12-17T08:08:00.000Z"
  });
  const secondReview = passedReview({
    round: 2,
    summary: "后端返工完成",
    finishedAt: "2026-12-17T08:10:00.000Z"
  });
  const run = sampleRun({
    stages: [implementation("backend"), backendRework],
    reviews: [firstReview, secondReview]
  });
  const evidence = workflowDeliveryEvidence(run);
  const frontend = evidence.roles.find(role => role.role === "frontend");
  assert.equal(frontend?.state, "unresolved");
  assert.match(frontend?.reason ?? "", /旧复核结论已失效/u);
  assert.equal(evidence.state, "blocked");
  assert.ok(evidence.blockers.some(blocker => blocker.includes("前端尚未交付可核验结果")));

  const reconfirmed = workflowDeliveryEvidence(sampleRun({
    stages: run.stages,
    reviews: [firstReview, {
      ...secondReview,
      roleReviews: [{
        role: "frontend",
        decision: "no_change_required",
        reason: "已重新核对第二版接口，现有前端无需修改"
      }]
    }]
  }));
  assert.equal(reconfirmed.roles.find(role => role.role === "frontend")?.state, "reviewed-no-change");
  assert.equal(reconfirmed.state, "ready");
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

const digestA = "a".repeat(64);
const digestB = "b".repeat(64);
const passedValidation = (overrides = {}) => ({
  actionId: "npm_test", status: "passed", summary: "测试通过", exitCode: 0,
  commandPreview: "npm test -- --watchAll=false",
  testStats: { run: 12, failures: 0, errors: 0, skipped: 1 },
  testedContentDigest: digestA, finalContentDigest: digestA,
  executedAt: "2026-12-17T08:08:00.000Z", recordedAt: "2026-12-17T08:08:01.000Z",
  ...overrides
});
const withValidation = (run, ...results) => ({
  ...run,
  planApproval: { ...approved, validationActions: ["npm_test"] },
  stages: run.stages.map((stage, index) => index === 0 ? { ...stage, validationResults: results } : stage),
});

test("验收状态区分实现完成、未验证、待合并、合并中、部分合并与已合并", () => {
  const base = sampleRun();
  // 改动直接落在工作区、没有需要合并的工作树：实现完成。
  const direct = workflowDeliveryEvidence({ ...base, mergeState: "completed", mergeCompleted: 0, mergeTotal: 0 });
  assert.equal(direct.acceptance.state, "implemented");
  assert.equal(direct.acceptance.merge.state, "not-needed");
  assert.equal(direct.acceptance.verification.state, "not-selected");
  assert.equal(workflowAcceptanceEvidence(base, direct).state, "implemented");

  // 工作树改动已全部合入：已合并，合并进度来自真实合并记录。
  const merged = workflowDeliveryEvidence({ ...base, mergeState: "completed", mergeCompleted: 2, mergeTotal: 2 });
  assert.equal(merged.acceptance.state, "merged");
  assert.deepEqual([merged.acceptance.merge.state, merged.acceptance.merge.completed, merged.acceptance.merge.total],
    ["completed", 2, 2]);
  assert.match(merged.acceptance.detail, /2 个工作树/u);

  // 合并途中：合并中。
  const merging = workflowDeliveryEvidence({ ...base, status: "implementing", mergeState: "merging", mergeCompleted: 1, mergeTotal: 2 });
  assert.equal(merging.acceptance.state, "merging");
  assert.equal(merging.state, "in-progress");

  // 冲突且已合入一部分：部分合并；一件都没合入：仍是待合并（被冲突挡住）。
  const pendingStages = roles => base.stages.map(stage => ({ ...stage, changeApplied: false, role: stage.role }));
  const conflict = workflowDeliveryEvidence({
    ...base, status: "halted", haltReason: "merge_conflict", mergeState: "conflict", mergeCompleted: 1, mergeTotal: 2,
    stages: pendingStages(),
  });
  assert.equal(conflict.acceptance.state, "partially-merged");
  assert.equal(conflict.acceptance.merge.state, "partial");
  assert.match(conflict.acceptance.detail, /合并发生文件冲突（已完成 1\/2）/u);
  const conflictNone = workflowDeliveryEvidence({
    ...base, status: "halted", haltReason: "merge_conflict", mergeState: "conflict", mergeCompleted: 0, mergeTotal: 2,
    stages: pendingStages(),
  });
  assert.equal(conflictNone.acceptance.state, "pending-merge");
  assert.equal(conflictNone.acceptance.merge.state, "conflict");

  // 依据齐全、改动仍在工作树里：待合并。
  const pending = workflowDeliveryEvidence({ ...base, stages: pendingStages() });
  assert.equal(pending.acceptance.state, "pending-merge");
  assert.equal(pending.acceptance.merge.state, "pending");
  assert.match(pending.acceptance.detail, /等待合入主工作区/u);

  // 审测或必需验证未通过：未验证，即使改动已合入也不说成已验收。
  const failed = workflowDeliveryEvidence(withValidation({ ...base, stages: pendingStages() },
    passedValidation({ status: "failed", summary: "用例失败", exitCode: 1, testStats: { run: 12, failures: 2, errors: 0, skipped: 0 } })));
  assert.equal(failed.acceptance.state, "unverified");
  assert.equal(failed.acceptance.verification.label, "验证或审测未通过");
  // 标题取更保守的事实：改动已合入但验证未通过，仍是未验证；合并情况作为并列字段显示。
  const mergedButFailed = workflowDeliveryEvidence(withValidation({
    ...base, mergeState: "completed", mergeCompleted: 2, mergeTotal: 2,
  }, passedValidation({ status: "failed" })));
  assert.equal(mergedButFailed.acceptance.state, "unverified");
  assert.equal(mergedButFailed.acceptance.merge.state, "completed");
  assert.match(mergedButFailed.acceptance.detail, /已合入主工作区，但验证或审测未通过，不能视为已验收/u);

  // 尚无实现结束、仅审测与进行中的运行如实说明。
  assert.equal(workflowDeliveryEvidence({ ...base, stages: [], reviews: [] }).acceptance.state, "none");
  assert.equal(workflowDeliveryEvidence({
    ...base, status: "implementing", stages: [{ ...implementation("frontend"), status: "running", finishedAt: undefined }],
    reviews: [],
  }).acceptance.state, "implementing");
  assert.equal(workflowDeliveryEvidence({ ...base, mode: "review_only", stages: [] }).acceptance.state, "review-only");
});

test("验收卡列出当前候选的实际文件改动，旧一轮和已作废阶段不算", () => {
  const run = sampleRun({
    stages: [
      implementation("frontend", { round: 1, files: [{ filePath: "old.txt", additions: 9, deletions: 9 }] }),
      implementation("backend", { round: 1 }),
      implementation("backend", {
        id: "fix-stage", phase: "fixing", round: 2, changeApplied: false,
        files: [
          { filePath: "src/api.ts", additions: 12, deletions: 3 },
          { filePath: "src/util.ts", additions: 4, deletions: 0 }
        ],
      }),
      implementation("frontend", { id: "stale-fix", phase: "fixing", round: 2, invalidatedAt: "2026-12-17T08:20:00.000Z",
        files: [{ filePath: "stale.txt", additions: 1, deletions: 1 }] }),
    ],
  });
  const evidence = workflowDeliveryEvidence(run);
  assert.equal(evidence.changes.length, 1);
  assert.deepEqual(evidence.changes[0], {
    role: "backend", label: "后端", stageId: "fix-stage",
    files: [{ path: "src/api.ts", additions: 12, deletions: 3 }, { path: "src/util.ts", additions: 4, deletions: 0 }],
    additions: 16, deletions: 3, location: "pending",
  });
  assert.deepEqual(workflowDeliveryEvidence(sampleRun()).changes.map(change => change.location), ["applied", "applied"]);
});

test("命令与测试执行统计按当前候选的执行次数汇总，每个动作只取最新一次的测试数字", () => {
  const first = passedValidation({
    status: "failed", exitCode: 1, executedAt: "2026-12-17T08:07:00.000Z",
    testStats: { run: 12, failures: 2, errors: 0, skipped: 0 },
  });
  const evidence = workflowDeliveryEvidence(withValidation(sampleRun(), first, passedValidation()));
  assert.deepEqual(evidence.execution, {
    runs: 2, passedRuns: 1, failedRuns: 1, tests: { run: 12, failures: 0, errors: 0, skipped: 1 },
  });
  assert.equal(evidence.validations[0].runs, 2);
  assert.equal(evidence.validations[0].commandPreview, "npm test -- --watchAll=false");
  assert.equal(evidence.validations[0].exitCode, 0);
  assert.equal(evidence.validations[0].state, "passed");
  // 没有可解析的统计时如实说明，不补 0 冒充执行过。
  const noStats = workflowDeliveryEvidence(withValidation(sampleRun(), passedValidation({ testStats: undefined })));
  assert.equal(noStats.execution.tests, null);
  assert.equal(noStats.execution.runs, 1);
});

test("用例全部被跳过时退出码为 0 也不算通过；没有摘要的旧通过记录标为历史未记录", () => {
  const skipped = workflowDeliveryEvidence(withValidation(sampleRun(), passedValidation({
    testStats: { run: 8, failures: 0, errors: 0, skipped: 8 },
  })));
  assert.equal(skipped.validations[0].state, "failed");
  assert.equal(skipped.validations[0].status, "no_tests");
  assert.match(skipped.validations[0].summary, /全部被跳过.*不算通过/u);
  assert.equal(skipped.acceptance.state, "unverified");
  assert.ok(skipped.blockers.some(item => /未通过（.*全部被跳过/u.test(item)));

  const legacy = workflowDeliveryEvidence(withValidation(sampleRun(),
    { actionId: "npm_test", status: "passed", summary: "测试通过", executedAt: "2026-12-17T08:08:00.000Z", recordedAt: "" }));
  assert.equal(legacy.validations[0].state, "unrecorded");
  assert.match(legacy.validations[0].summary, /^历史未记录/u);
  assert.equal(legacy.acceptance.state, "unverified");
  assert.ok(legacy.blockers.some(item => /历史未记录被测内容/u.test(item)));

  // 合并复验退回只核对合并文件的通过结果：标为核验范围不足，不作为交付通过依据，命令结果保留。
  const limited = workflowDeliveryEvidence(withValidation(sampleRun(),
    passedValidation({ contentScope: "changed-files" })));
  assert.equal(limited.validations[0].state, "insufficient-scope");
  assert.match(limited.validations[0].summary, /核验范围不足.*不作为交付通过依据.*保留供排查/u);
  assert.equal(limited.acceptance.verification.state, "unverified");
  assert.ok(limited.blockers.some(item => /核验范围不足/u.test(item)));

  // 升级前完成的旧阶段没有可核对的证据：角色标为历史未记录，而不是笼统的待补齐。
  const oldStage = implementation("backend", { reuseEvidence: undefined });
  const roles = workflowRoleEvidence(sampleRun({ stages: [implementation("frontend"), oldStage] }));
  assert.equal(roles[1].legacy, true);
  assert.match(roles[1].reason, /^历史未记录/u);
  assert.equal(roles[0].legacy, undefined);
});

test("导出包含验收状态、合并与验证结论、候选变更和执行统计", () => {
  const markdown = workflowDeliveryMarkdown(workflowDeliveryEvidence(withValidation(
    sampleRun({ mergeState: "completed", mergeCompleted: 1, mergeTotal: 1 }), passedValidation(),
  )));
  assert.match(markdown, /验收：已合并（合并：已合并 · 验证：必需验证与审测通过）/u);
  assert.match(markdown, /#### 候选变更/u);
  assert.match(markdown, /前端：1 个文件 · \+2 \/ -0 · 已在主工作区/u);
  assert.match(markdown, /必需验证执行：共 1 次 · 其中通过 1 次、未通过 0 次 · 用例 12（失败 0、错误 0、跳过 1）/u);
});

test("验收卡展示验收状态、候选变更与执行统计；审测问题单展示是否阻塞、影响、位置与证据", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const panel = read("../src/components/studio/RunDiagnosisPanel.tsx");
  assert.match(panel, /data-testid="delivery-acceptance"/u);
  assert.match(panel, /className=\{`delivery-acceptance-state is-\$\{evidence\.acceptance\.state\}`\}/u);
  assert.match(panel, /合并：\{evidence\.acceptance\.merge\.label\}/u);
  assert.match(panel, /aria-label="候选变更"/u);
  assert.match(panel, /changeLocationLabels\[change\.location\]/u);
  assert.match(panel, /批准第 \$\{evidence\.plan\.approvedVersion\} 版计划时选定/u);
  assert.match(panel, /data-testid="delivery-test-stats"/u);
  assert.match(panel, /evidence\.execution\.passedRuns/u);
  // 旧记录如实标为历史未记录，不显示成已验证或笼统的待补齐；降级范围如实标为核验范围不足。
  assert.match(panel, /case "unrecorded": return "历史未记录"/u);
  assert.match(panel, /case "insufficient-scope": return "核验范围不足"/u);
  assert.match(panel, /if \(role\.legacy\) return "历史未记录"/u);
  assert.match(panel, /item\.status === "no_tests" \? "未实际执行测试"/u);

  assert.match(panel, /case "missing": return "待验证"/u);
  assert.match(panel, /item\.status === "aborted"\) return "已取消"/u);
  assert.match(panel, /item\.status === "rejected"\) return "未获批准"/u);
  assert.match(panel, /item\.status === "approval_timeout"\) return "审批超时"/u);
  const issues = read("../src/components/studio/WorkflowIssueList.tsx");
  assert.match(issues, /workflowIssueBlockingLabel\(issue\.severity\)/u);
  assert.match(issues, /workflowIssueImpactLabel\(issue\.impact\)/u);
  assert.match(issues, /workflowIssueLocation\(issue\)/u);
  assert.match(issues, /issue\.evidence &&/u);

  const styles = read("../src/styles/app.css");
  for (const selector of [
    ".delivery-acceptance-state.is-unverified", ".delivery-acceptance-state.is-pending-merge",
    ".delivery-acceptance-state.is-partially-merged", ".delivery-acceptance-state.is-merged",
    ".delivery-change-location.is-pending", ".workflow-issue-fact.is-blocker", ".workflow-issue-evidence pre",
  ]) {
    assert.ok(styles.includes(selector), selector);
  }
});
