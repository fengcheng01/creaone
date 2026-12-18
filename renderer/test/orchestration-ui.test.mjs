/**
 * 内置多 Agent 闭环编排流水线前端纯逻辑单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ORCHESTRATION_PRESETS,
  DEFAULT_ORCHESTRATION_PROFILE,
  applyOrchestrationPreset,
  applyWorkflowRunDelta,
  filterWorkflowRunsBySession,
  hasActiveWorkflowRun,
  mergeWorkflowRunLists,
  normalizeOrchestrationProfile,
  parseOrchestrateCommand,
  resolveMatchingPresetId,
  resolveModeRequiredRoles,
  resolveWorkflowApprovalAttention,
  resolveWorkflowCurrentPhaseLabel,
  resolveWorkflowHaltReasonLabel,
  resolveWorkflowPhaseSteps,
  resolveWorkflowStatusMeta,
  sortWorkflowRunsForTimeline,
  upsertWorkflowRun,
  validateOrchestrationProfile
} from "../src/utils/orchestration.ts";

const rendererRoot = fileURLToPath(new URL("..", import.meta.url));
const drawerSource = readFileSync(join(rendererRoot, "src/components/studio/NodeInspectorDrawer.tsx"), "utf8");
const studioSource = readFileSync(join(rendererRoot, "src/components/studio/OrchestratorStudio.tsx"), "utf8");
const runCardSource = readFileSync(join(rendererRoot, "src/components/WorkflowRunCard.tsx"), "utf8");
const diagnosisSource = readFileSync(join(rendererRoot, "src/components/studio/RunDiagnosisPanel.tsx"), "utf8");
const issueListSource = readFileSync(join(rendererRoot, "src/components/studio/WorkflowIssueList.tsx"), "utf8");

function createWorkflowRun(overrides = {}) {
  return {
    id: "wf-1",
    sessionId: "sess-1",
    workspaceId: "ws-1",
    turnId: "turn-wf-1",
    mode: "full",
    prompt: "实现多 Agent 闭环编排页面",
    status: "planning",
    currentPhase: "正在执行规划与架构设计",
    round: 0,
    maxRounds: 3,
    profileSnapshot: DEFAULT_ORCHESTRATION_PROFILE,
    specMd: "",
    tasksMd: "",
    reviews: [],
    stages: [],
    finalReportMd: "",
    haltReason: null,
    checkpointIds: [],
    errorMessage: null,
    createdAt: "2026-12-04T10:00:00.000Z",
    updatedAt: "2026-12-04T10:00:00.000Z",
    ...overrides
  };
}

test("内置 5 套编排预设匹配与一键填充逻辑准确", () => {
  assert.equal(DEFAULT_ORCHESTRATION_PRESETS.length, 5);
  assert.equal(
    resolveMatchingPresetId(DEFAULT_ORCHESTRATION_PROFILE, DEFAULT_ORCHESTRATION_PRESETS),
    "unified-implementation"
  );

  // 切换为 Claude + Codex 双核预设
  const claudeCodexPreset = DEFAULT_ORCHESTRATION_PRESETS.find((p) => p.id === "claude-codex");
  assert.ok(claudeCodexPreset);
  const applied = applyOrchestrationPreset(DEFAULT_ORCHESTRATION_PROFILE, claudeCodexPreset);
  assert.equal(applied.presetId, "claude-codex");
  assert.equal(applied.roles.planner.harnessId, "claude-code");
  assert.equal(applied.roles.backend.harnessId, "codex");
  assert.equal(
    resolveMatchingPresetId(applied, DEFAULT_ORCHESTRATION_PRESETS),
    "claude-codex"
  );

  // 手动修改单一角色后应识别为 custom 自定义组合
  const customized = {
    ...applied,
    roles: {
      ...applied.roles,
      reviewer: { ...applied.roles.reviewer, harnessId: "deepseek-harness" }
    }
  };
  assert.equal(resolveMatchingPresetId(customized, DEFAULT_ORCHESTRATION_PRESETS), "custom");
});

test("编排工作台右侧抽屉提供关闭按钮与 Escape，计划审批可选本次验证动作", () => {
  assert.match(drawerSource, /aria-label="关闭右侧面板"/u);
  assert.match(drawerSource, /onClick=\{onClose\}/u);
  assert.match(drawerSource, /event\.key !== "Escape"/u);
  assert.match(studioSource, /onClose=\{\(\) => setInspectorOpen\(false\)\}/u);
  assert.match(studioSource, /studio-plan-validation-option/u);
  assert.match(studioSource, /validationPresets\.filter\(\(preset\) => preset\.enabled\)/u);
  assert.match(studioSource, /preset\.description/u);
  assert.match(studioSource, /validationActions: selectedValidationActions/u);
  assert.match(runCardSource, /workflow-approval-validation/u);
  assert.match(runCardSource, /validationPresets\.filter\(\(preset\) => preset\.enabled\)/u);
  assert.match(runCardSource, /\?\s*\{\s*validationActions\s*\}/u);
  // 审批卡需说明“勾选即必需验证”，并澄清需求文字不会自动成为系统门禁。
  assert.match(studioSource, /studio-plan-validation-note/u);
  assert.match(studioSource, /不会自动成为系统强制门禁/u);
  assert.match(runCardSource, /workflow-approval-validation-note/u);
  assert.match(runCardSource, /不会自动成为系统强制门禁/u);
});

test("审测问题与测试失败从原始输出中独立展示，横幅可直接打开问题单", () => {
  assert.match(studioSource, /openRuntimeView\(observedReviewNodeId, "output", "issues"\)/u);
  assert.match(studioSource, /currentIssueSummary\.actionable/u);
  assert.match(drawerSource, /<StageFailureEvidence/u);
  assert.match(drawerSource, /<WorkflowIssueList/u);
  assert.match(drawerSource, /data-runtime-section="issues"/u);
  assert.match(drawerSource, /<details className="studio-raw-output">/u);
  assert.match(diagnosisSource, /<TimingBreakdown timing=\{diagnosis\.timing\}/u);
  assert.match(diagnosisSource, /最近一轮审测问题/u);
  assert.match(diagnosisSource, /entry\.status === "completed" && entry\.deliveryState === "blocked"/u);
  assert.match(diagnosisSource, /run-trend-delivery-gap[\s\S]*依据有缺口/u);
  assert.match(diagnosisSource, /已核验交付耗时中位数/u);
  assert.match(diagnosisSource, /entry\.legacyUnverified[\s\S]*历史未核验/u);
  assert.match(issueListSource, /workflow-issue-panel/u);
  assert.match(issueListSource, /修复建议/u);
  // 结果页展示必需验证结果，并对未勾选场景说明自然语言不自动成为门禁。
  assert.match(diagnosisSource, /delivery-validation-list/u);
  assert.match(diagnosisSource, /验证已过期/u);
  assert.match(diagnosisSource, /不会自动成为系统强制门禁/u);
});

test("节点详情展示实际派发材料和按真实事件记录的耗时拆解", () => {
  assert.match(drawerSource, /data-runtime-section="handoff"/u);
  assert.match(drawerSource, /交给该节点的材料/u);
  assert.match(drawerSource, /runtimeStage\?\.handoff/u);
  assert.match(drawerSource, /接口与验收约定/u);
  assert.match(drawerSource, /已授权验证/u);
  assert.match(drawerSource, /data-runtime-section="timing"/u);
  assert.match(drawerSource, /computeWorkflowNodeTiming/u);
  assert.match(drawerSource, /等依赖[\s\S]*等审批[\s\S]*等并发名额[\s\S]*实际执行/u);
  assert.match(drawerSource, /只读真实事件，不按总时长猜测/u);
});

test("编排配置规范化与参数边界校验（maxReviewRounds 1..5 与引擎非空）", () => {
  const normalized = normalizeOrchestrationProfile({
    maxReviewRounds: 99,
    injectIntoMasterPrompt: false
  });
  assert.equal(normalized.maxReviewRounds, 5);
  assert.equal(normalized.injectIntoMasterPrompt, false);
  assert.equal(normalized.roles.planner.harnessId, "antigravity");

  assert.equal(validateOrchestrationProfile(normalized).valid, true);

  const invalidRounds = { ...normalized, maxReviewRounds: 0 };
  const resRounds = validateOrchestrationProfile(invalidRounds);
  assert.equal(resRounds.valid, false);
  assert.ok(resRounds.errors.some((e) => e.includes("1 到 5")));

  const invalidHarness = {
    ...normalized,
    roles: {
      ...normalized.roles,
      backend: { harnessId: "", modelId: "", extraPrompt: "" }
    }
  };
  const resHarness = validateOrchestrationProfile(invalidHarness);
  assert.equal(resHarness.valid, false);
  assert.ok(resHarness.errors.some((e) => e.includes("后端实现")));
});

test("编排配置规范化保留模型三态与显式共享连接", () => {
  const normalized = normalizeOrchestrationProfile({
    roles: {
      planner: {
        harnessId: "claude-code",
        modelId: "native-model",
        modelSource: "native",
        sharedConnectionId: "stale-shared-connection",
        extraPrompt: ""
      },
      reviewer: {
        harnessId: "claude-code",
        modelId: "shared-model",
        modelSource: "creaone",
        sharedConnectionId: "connection-a",
        extraPrompt: ""
      }
    }
  });
  assert.equal(normalized.roles.planner.modelSource, "native");
  assert.equal(Object.hasOwn(normalized.roles.planner, "sharedConnectionId"), false);
  assert.equal(normalized.roles.reviewer.modelSource, "creaone");
  assert.equal(normalized.roles.reviewer.sharedConnectionId, "connection-a");
});

test("流水线步骤条投影覆盖规划门禁、按责返工、只读模式与熔断完成态", () => {
  // 1. 等待人工确认状态
  const awaitingRun = createWorkflowRun({
    status: "awaiting_approval",
    specMd: "# 架构规格",
    tasksMd: "- 任务1",
    stages: [
      {
        id: "st-1",
        phase: "planning",
        role: "planner",
        round: 0,
        harnessId: "antigravity",
        modelId: "",
        status: "completed",
        summary: "已产出规格书"
      }
    ]
  });
  const awaitingSteps = resolveWorkflowPhaseSteps(awaitingRun);
  assert.equal(awaitingSteps.find((s) => s.id === "planning")?.state, "done");
  assert.equal(awaitingSteps.find((s) => s.id === "approval")?.state, "active");
  assert.equal(awaitingSteps.find((s) => s.id === "implementing")?.state, "pending");

  // 2. review_only 模式应跳过规划与门禁
  const reviewOnlyRun = createWorkflowRun({
    mode: "review_only",
    status: "reviewing",
    round: 1
  });
  const reviewSteps = resolveWorkflowPhaseSteps(reviewOnlyRun);
  assert.equal(reviewSteps.find((s) => s.id === "planning")?.state, "skipped");
  assert.equal(reviewSteps.find((s) => s.id === "approval")?.state, "skipped");
  assert.equal(reviewSteps.find((s) => s.id === "reviewing")?.state, "active");

  // 3. 契约冲突熔断状态
  const haltedRun = createWorkflowRun({
    status: "halted",
    haltReason: "contract_conflict",
    round: 1,
    specMd: "# Spec",
    reviews: [
      {
        round: 1,
        passed: false,
        summary: "契约冲突",
        issues: [
          {
            id: "iss-1",
            severity: "blocker",
            owner: "contract",
            summary: "字段类型不一致"
          }
        ],
        finishedAt: "2026-12-04T10:05:00.000Z"
      }
    ]
  });
  const haltedSteps = resolveWorkflowPhaseSteps(haltedRun);
  assert.equal(haltedSteps.find((s) => s.id === "reviewing")?.state, "warning");
  assert.equal(haltedSteps.find((s) => s.id === "delivery")?.state, "warning");
  assert.ok(resolveWorkflowHaltReasonLabel(haltedRun.haltReason).includes("契约冲突"));
  const workspaceChanged = {
    ...haltedRun,
    haltReason: "review_workspace_changed"
  };
  const workspaceChangedSteps = resolveWorkflowPhaseSteps(workspaceChanged);
  assert.equal(workspaceChangedSteps.find((s) => s.id === "reviewing")?.state, "warning");
  assert.equal(workspaceChangedSteps.find((s) => s.id === "delivery")?.state, "warning");
  assert.match(resolveWorkflowHaltReasonLabel(workspaceChanged.haltReason), /暂停交付.*重新审测/u);
  assert.equal(resolveWorkflowStatusMeta("halted", "review_workspace_changed").label, "已暂停待复查");

  // 4. 完成交付态
  const completedRun = createWorkflowRun({
    status: "completed",
    round: 2,
    specMd: "# Spec",
    finalReportMd: "# 终审报告"
  });
  const doneSteps = resolveWorkflowPhaseSteps(completedRun);
  assert.equal(doneSteps.every((s) => s.state === "done"), true);
  assert.equal(resolveWorkflowStatusMeta("completed").isActive, false);
});

test("编排待审批提示统一覆盖规划门禁与运行中的工具审批", () => {
  assert.deepEqual(resolveWorkflowApprovalAttention(null, 2), { active: false, label: "" });
  assert.deepEqual(
    resolveWorkflowApprovalAttention({ status: "awaiting_approval" }, 0),
    { active: true, label: "待审批" }
  );
  assert.deepEqual(
    resolveWorkflowApprovalAttention({ status: "implementing" }, 0),
    { active: false, label: "" }
  );
  assert.deepEqual(
    resolveWorkflowApprovalAttention({ status: "implementing" }, 2),
    { active: true, label: "待审批 2" }
  );
  assert.deepEqual(
    resolveWorkflowApprovalAttention({ status: "fixing" }, 1),
    { active: true, label: "待审批 1" }
  );
  assert.deepEqual(
    resolveWorkflowApprovalAttention({ status: "completed" }, 3),
    { active: false, label: "" }
  );
});

test("流水线列表增量归并、时间线排序、活跃检测与 /orchestrate 命令解析", () => {
  const r1 = createWorkflowRun({
    id: "wf-1",
    status: "completed",
    createdAt: "2026-12-04T10:00:00.000Z"
  });
  const r2 = createWorkflowRun({
    id: "wf-2",
    status: "implementing",
    createdAt: "2026-12-04T10:10:00.000Z"
  });

  let list = upsertWorkflowRun([], r1);
  list = upsertWorkflowRun(list, r2);
  assert.deepEqual(
    list.map((r) => r.id),
    ["wf-2", "wf-1"]
  );
  assert.equal(hasActiveWorkflowRun(list), true);

  // 更新 r2 为终态后，不再存在活跃流水线
  list = upsertWorkflowRun(list, { ...r2, status: "cancelled" });
  assert.equal(hasActiveWorkflowRun(list), false);

  // 时间线排序按时间正序
  assert.deepEqual(
    sortWorkflowRunsForTimeline(list).map((r) => r.id),
    ["wf-1", "wf-2"]
  );

  // 不同模式涉及角色校验
  assert.deepEqual(resolveModeRequiredRoles("frontend_only"), ["planner", "frontend", "reviewer"]);
  assert.deepEqual(resolveModeRequiredRoles("backend_only"), ["planner", "backend", "reviewer"]);
  assert.deepEqual(resolveModeRequiredRoles("review_only"), ["reviewer", "frontend", "backend"]);
  assert.deepEqual(resolveModeRequiredRoles("full", "unified"), ["planner", "frontend", "reviewer"]);
  assert.deepEqual(resolveModeRequiredRoles("backend_only", "unified"), ["planner", "frontend", "reviewer"]);
  assert.deepEqual(resolveModeRequiredRoles("review_only", "unified"), ["reviewer", "frontend"]);

  // /orchestrate 斜杠命令解析
  assert.deepEqual(parseOrchestrateCommand("/orchestrate 新增用户设置页"), {
    matched: true,
    prompt: "新增用户设置页"
  });
  assert.deepEqual(parseOrchestrateCommand("  /ORCHESTRATE  "), {
    matched: true,
    prompt: ""
  });
  assert.deepEqual(parseOrchestrateCommand("/compact"), {
    matched: false,
    prompt: ""
  });
});

test("ISS-001 回归：跨会话切换、新建会话或空会话状态时，不沿用上一会话的活跃流水线", () => {
  const activeRunInSessionA = createWorkflowRun({
    id: "wf-session-a",
    sessionId: "sess-a",
    status: "awaiting_approval"
  });
  const completedRunInSessionB = createWorkflowRun({
    id: "wf-session-b",
    sessionId: "sess-b",
    status: "completed"
  });

  const cachedRuns = [activeRunInSessionA, completedRunInSessionB];

  // 会话 A 中存在 awaiting_approval 活跃流水线
  assert.equal(filterWorkflowRunsBySession(cachedRuns, "sess-a").length, 1);
  assert.equal(hasActiveWorkflowRun(cachedRuns, "sess-a"), true);

  // 新建会话 C（或切换到只有已完成记录的会话 B）时，不应看到会话 A 的卡片，也不应被会话 A 的活跃态误拦截
  assert.deepEqual(filterWorkflowRunsBySession(cachedRuns, "sess-c"), []);
  assert.equal(hasActiveWorkflowRun(cachedRuns, "sess-c"), false);
  assert.equal(hasActiveWorkflowRun(cachedRuns, "sess-b"), false);
  assert.deepEqual(
    filterWorkflowRunsBySession(cachedRuns, "sess-b").map((r) => r.id),
    ["wf-session-b"]
  );

  // 删除最后一个会话或切换至无会话工作空间（activeSessionId 为 null）时同样完全隔离
  assert.deepEqual(filterWorkflowRunsBySession(cachedRuns, null), []);
  assert.equal(hasActiveWorkflowRun(cachedRuns, null), false);

  // ISS-002：currentPhase 原始英文枚举稳定映射为中文进展文案
  assert.equal(resolveWorkflowCurrentPhaseLabel("awaiting_approval"), "等待人工确认规划方案");
  assert.equal(resolveWorkflowCurrentPhaseLabel("implementing"), "编码实现与隔离合并中");
  assert.equal(resolveWorkflowCurrentPhaseLabel("completed"), "已完成闭环交付");
});

test("运行轨迹增量按版本只替换变化阶段，版本断档或阶段缺失要求完整回源", () => {
  const stages = [
    { id: "plain", phase: "planning", role: "planner", round: 0, harnessId: "codex", modelId: "", status: "completed", summary: "规划" },
    { id: "work", phase: "implementing", role: "backend", round: 0, harnessId: "codex", modelId: "", status: "running", summary: "实现" }
  ];
  const base = createWorkflowRun({ revision: 7, stages });
  const changed = { ...stages[1], summary: "实现完成", status: "completed" };
  const applied = applyWorkflowRunDelta([base], { runId: base.id, revision: 8, stages: [changed] });
  assert.equal(applied.gap, false);
  assert.equal(applied.runs[0].revision, 8);
  assert.equal(applied.runs[0].stages[0], stages[0]);
  assert.deepEqual(applied.runs[0].stages[1], changed);

  assert.equal(applyWorkflowRunDelta([base], { runId: base.id, revision: 9, stages: [changed] }).gap, true);
  assert.equal(applyWorkflowRunDelta([base], { runId: "missing", revision: 8, stages: [] }).gap, true);
  assert.equal(applyWorkflowRunDelta([base], { runId: base.id, revision: 8, stages: [{ ...changed, id: "unknown" }] }).gap, true);
});

test("全量编排响应逐条按版本合并，不覆盖先到的终态也不混入其他会话", () => {
  const current = createWorkflowRun({ id: "wf-a", sessionId: "sess-a", status: "completed", revision: 12 });
  const older = createWorkflowRun({ id: "wf-a", sessionId: "sess-a", status: "reviewing", revision: 10 });
  const newerOther = createWorkflowRun({ id: "wf-b", sessionId: "sess-b", status: "planning", revision: 20 });
  const merged = mergeWorkflowRunLists([current], [older, newerOther], "sess-a");
  assert.equal(merged.length, 1);
  assert.equal(merged[0].status, "completed");
  assert.equal(merged[0].revision, 12);
  assert.deepEqual(upsertWorkflowRun([current], older)[0].status, "completed");
});
