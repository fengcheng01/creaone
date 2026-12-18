import assert from "node:assert/strict";
import test from "node:test";
import { applyRouting, withReviewChecks } from "../../common/workflow-routing.ts";
import {
  availableTrialScenarios,
  buildActualWorkflowPath,
  compareWorkflowRuleVersions,
  diagnoseWorkflowRun,
  formatWorkflowDuration,
  recentWorkflowTrend,
  summarizeWorkflowApprovals,
  summarizeWorkflowChecks,
  workflowRuleVersionGroups,
  workflowRuleSignature,
  workflowRuleVersion,
  workflowRunTiming,
  workflowRunAuditMarkdown
} from "../../common/workflow-diagnosis.ts";
import {
  DEFAULT_ORCHESTRATION_PRESETS,
  DEFAULT_ORCHESTRATION_PROFILE
} from "../src/utils/orchestration.ts";
import { createFallbackWorkflowGraphsState } from "../src/utils/workflowGraph.ts";

const standardProfile = {
  ...DEFAULT_ORCHESTRATION_PROFILE,
  presetId: "all-star",
  implementationMode: "standard"
};

function sampleGraph() {
  const base = createFallbackWorkflowGraphsState(
    DEFAULT_ORCHESTRATION_PRESETS,
    standardProfile
  ).graphs.find(graph => graph.id === "all-star");
  assert.ok(base);
  const routed = applyRouting(base, {
    first: "independent",
    maxRevisions: 1,
    frontend: true,
    backend: true
  }, 2);
  return withReviewChecks(routed, [{
    id: "check-doc",
    role: "custom",
    type: "role",
    title: "文档检查",
    icon: "📄",
    prompt: "核对使用说明与实际行为。",
    permission: "read_only",
    harnessId: "creaone-native",
    modelId: "",
    x: 0,
    y: 0
  }]);
}

function stageFactory() {
  let cursor = Date.parse("2026-12-15T10:00:00.000Z");
  return (overrides) => {
    const duration = overrides.durationMs ?? 100;
    const startedAt = new Date(cursor).toISOString();
    const finishedAt = overrides.status === "running" || overrides.status === "queued"
      ? undefined
      : new Date(cursor + duration).toISOString();
    cursor += duration;
    const { durationMs, ...rest } = overrides;
    return {
      id: "stage-" + cursor,
      phase: "reviewing",
      role: "reviewer",
      round: 1,
      harnessId: "creaone-native",
      modelId: "primary",
      status: "completed",
      summary: "",
      startedAt,
      finishedAt,
      ...rest
    };
  };
}

function sampleRun(graph, overrides = {}) {
  return {
    id: "run-diagnosis",
    sessionId: "sess-1",
    workspaceId: "ws-1",
    turnId: "turn-1",
    mode: "full",
    prompt: "核对文档并交付",
    status: "completed",
    currentPhase: "completed",
    round: 1,
    maxRounds: 2,
    profileSnapshot: { ...standardProfile, maxReviewRounds: 2 },
    specMd: "# 规格书\n核对文档",
    tasksMd: "# 任务拆解\n执行检查",
    reviews: [],
    stages: [],
    finalReportMd: "完成",
    haltReason: null,
    checkpointIds: [],
    errorMessage: null,
    graphSnapshot: graph,
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:01:00.000Z",
    ...overrides
  };
}

function verifiedStageEvidence() {
  return {
    version: 1,
    inputDigest: "a".repeat(64),
    inputContextDigest: "d".repeat(64),
    contractDigest: "b".repeat(64),
    upstream: [],
    productDigest: "c".repeat(64),
    capturedAt: "2026-12-15T09:05:00.000Z"
  };
}

function verifiedRun(graph, id, createdAt, updatedAt, overrides = {}) {
  const stages = ["frontend", "backend"].map(role => ({
    id: `${id}-${role}`,
    phase: "implementing",
    role,
    round: 1,
    harnessId: "creaone-native",
    modelId: "primary",
    status: "completed",
    summary: `${role} 已完成`,
    files: [{ filePath: `${role}.txt`, additions: 1, deletions: 0 }],
    changeApplied: true,
    reuseEvidence: verifiedStageEvidence(),
    finishedAt: updatedAt
  }));
  return sampleRun(graph, {
    id,
    status: "completed",
    planVersion: 1,
    planApproval: { version: 1, digest: "a".repeat(64), approvedAt: createdAt },
    stages,
    reviews: [{
      round: 1,
      planVersion: 1,
      passed: true,
      summary: "当前版本通过",
      issues: [],
      finishedAt: updatedAt
    }],
    createdAt,
    updatedAt,
    ...overrides
  });
}

test("近期趋势只取同会话、同图、同模式最近十次终态，保留历史顺序", () => {
  const graph = sampleGraph();
  const history = Array.from({ length: 12 }, (_, index) => sampleRun(graph, {
    id: String(index), createdAt: new Date(Date.UTC(2026, 11, 15, 9, index)).toISOString()
  }));
  const selected = sampleRun(graph, { status: "reviewing" });
  const excluded = [
    selected,
    sampleRun(graph, { sessionId: "other" }),
    sampleRun(graph, { mode: "review_only" }),
    sampleRun({ ...graph, id: "other" }),
    sampleRun(undefined),
    sampleRun(graph, { createdAt: "invalid" })
  ];
  const runs = [...history, ...excluded];
  const trend = recentWorkflowTrend(selected, runs);
  assert.deepEqual(trend.entries.map(entry => entry.id), history.slice(2).reverse().map(run => run.id));
  assert.deepEqual(runs, [...history, ...excluded]);
  assert.equal(recentWorkflowTrend(selected, [...excluded, history[0]]), null);
  assert.equal(recentWorkflowTrend(sampleRun(undefined), runs), null);
});

test("近期趋势拆分已核验交付与历史未核验，中位数只使用已核验样本", () => {
  const graph = sampleGraph();
  const stages = [
    {
      id: "frontend-ready",
      phase: "implementing",
      role: "frontend",
      round: 1,
      harnessId: "creaone-native",
      modelId: "primary",
      status: "completed",
      summary: "前端已完成",
      files: [{ filePath: "frontend.txt", additions: 2, deletions: 0 }],
      changeApplied: true,
      reuseEvidence: verifiedStageEvidence(),
      finishedAt: "2026-12-15T09:04:00.000Z"
    },
    {
      id: "backend-ready",
      phase: "implementing",
      role: "backend",
      round: 1,
      harnessId: "creaone-native",
      modelId: "primary",
      status: "completed",
      summary: "后端已完成",
      files: [{ filePath: "backend.txt", additions: 2, deletions: 0 }],
      changeApplied: true,
      reuseEvidence: verifiedStageEvidence(),
      finishedAt: "2026-12-15T09:04:30.000Z"
    }
  ];
  const review = {
    round: 1,
    planVersion: 1,
    passed: true,
    summary: "当前版本通过",
    issues: [],
    finishedAt: "2026-12-15T09:05:00.000Z"
  };
  const approval = {
    version: 1,
    digest: "a".repeat(64),
    approvedAt: "2026-12-15T09:00:00.000Z"
  };
  const ready = sampleRun(graph, {
    id: "ready",
    planVersion: 1,
    planApproval: approval,
    stages,
    reviews: [review],
    createdAt: "2026-12-15T09:00:00.000Z",
    updatedAt: "2026-12-15T09:05:00.000Z"
  });
  const blocked = sampleRun(graph, {
    id: "blocked",
    planVersion: 2,
    planApproval: approval,
    stages,
    reviews: [review],
    createdAt: "2026-12-15T09:01:00.000Z",
    updatedAt: "2026-12-15T09:06:00.000Z"
  });
  const legacy = sampleRun(graph, {
    id: "legacy",
    createdAt: "2026-12-15T09:02:00.000Z",
    updatedAt: "2026-12-15T09:17:00.000Z"
  });
  const selected = sampleRun(graph, { id: "selected", status: "reviewing" });
  const trend = recentWorkflowTrend(selected, [ready, blocked, legacy]);

  const readyEntry = trend.entries.find(entry => entry.id === "ready");
  const blockedEntry = trend.entries.find(entry => entry.id === "blocked");
  const legacyEntry = trend.entries.find(entry => entry.id === "legacy");
  assert.equal(readyEntry?.deliveryState, "ready");
  assert.equal(readyEntry?.verifiedDelivery, true);
  assert.equal(blockedEntry?.deliveryState, "blocked");
  assert.equal(blockedEntry?.verifiedDelivery, false);
  assert.equal(legacyEntry?.deliveryState, "unverified");
  assert.equal(legacyEntry?.verifiedDelivery, false);
  assert.equal(legacyEntry?.legacyUnverified, true);
  assert.equal(trend.verifiedDeliveries, 1);
  assert.equal(trend.legacyUnverified, 1);
  assert.equal(trend.medianMs, 300_000);
});

test("返工按任务去重，交付中位数排除异常时间、熔断、失败和取消", () => {
  const graph = sampleGraph();
  const stage = stageFactory();
  const verifiedCompleted = verifiedRun(graph, "done", "2026-12-15T10:00:00.000Z", "2026-12-15T10:01:00.000Z");
  const completed = {
    ...verifiedCompleted,
    stages: [
      stage({ phase: "fixing", role: "frontend" }),
      stage({ phase: "fixing", role: "backend" }),
      ...verifiedCompleted.stages
    ]
  };
  const runs = [
    completed,
    verifiedRun(graph, "second", "2026-12-15T10:00:00.000Z", "2026-12-15T10:00:30.000Z"),
    sampleRun(graph, { id: "legacy", updatedAt: "invalid" }),
    sampleRun(graph, { id: "halted", status: "halted", updatedAt: "2026-12-15T10:05:00Z" }),
    sampleRun(graph, { id: "failed", status: "failed", stages: [stage({ phase: "fixing", status: "failed" })] }),
    sampleRun(graph, { id: "cancelled", status: "cancelled", stages: [stage({ phase: "fixing", status: "queued" })] })
  ];
  const trend = recentWorkflowTrend(completed, runs);
  assert.equal(trend.verifiedDeliveries, 2);
  assert.equal(trend.legacyUnverified, 1);
  assert.equal(trend.reworked, 2);
  assert.equal(trend.medianMs, 45_000);
  assert.equal(trend.longestMs, 300_000);
  assert.equal(trend.entries.find(entry => entry.id === "legacy").durationMs, null);
  assert.equal(recentWorkflowTrend(completed, runs.slice(1)).medianMs, 30_000);
  assert.equal(recentWorkflowTrend(completed, runs.slice(3)).medianMs, null);
  assert.equal(formatWorkflowDuration(119_900), "2 分 0 秒");
});

test("趋势按执行规则分组，忽略布局变化并隔离规则修改前的历史样本", () => {
  const graph = sampleGraph();
  const selected = sampleRun(graph, { id: "current" });
  const cosmetic = {
    ...graph,
    name: "重新命名的画布",
    updatedAt: "2026-12-16T00:00:00.000Z",
    nodes: graph.nodes.map(node => ({ ...node, x: node.x + 120, y: node.y + 40, icon: "✦" }))
  };
  const changedModel = {
    ...graph,
    nodes: graph.nodes.map(node =>
      node.role === "reviewer" ? { ...node, modelId: "different-model" } : node)
  };
  const changedProfile = {
    ...DEFAULT_ORCHESTRATION_PROFILE,
    maxReviewRounds: 2,
    haltOnRepeatedError: false
  };
  const sameRule = [
    sampleRun(graph, { id: "same-1", createdAt: "2026-12-15T09:00:00.000Z" }),
    sampleRun(cosmetic, { id: "same-2", createdAt: "2026-12-15T09:01:00.000Z" })
  ];
  const changedRules = [
    sampleRun(changedModel, { id: "model-change", createdAt: "2026-12-15T09:02:00.000Z" }),
    sampleRun(graph, {
      id: "profile-change",
      profileSnapshot: changedProfile,
      createdAt: "2026-12-15T09:03:00.000Z"
    })
  ];
  assert.equal(workflowRuleSignature(sameRule[0]), workflowRuleSignature(sameRule[1]));
  assert.notEqual(workflowRuleSignature(sameRule[0]), workflowRuleSignature(changedRules[0]));
  assert.notEqual(workflowRuleSignature(sameRule[0]), workflowRuleSignature(changedRules[1]));
  assert.equal(workflowRuleVersion(sameRule[0]), workflowRuleVersion(sameRule[1]));
  assert.match(workflowRuleVersion(selected), /^[0-9A-F]{8}$/u);

  const trend = recentWorkflowTrend(selected, [...sameRule, ...changedRules]);
  assert.deepEqual(trend.entries.map(entry => entry.id), ["same-2", "same-1"]);
  assert.equal(trend.otherRuleRuns, 2);
  assert.equal(trend.ruleVersion, workflowRuleVersion(selected));

  const sparse = recentWorkflowTrend(selected, [sameRule[0], changedRules[0]]);
  assert.equal(sparse.entries.length, 1);
  assert.equal(sparse.otherRuleRuns, 1);
});

test("跨规则版本对比按版本汇总指标，并列出冻结配置的具体差异", () => {
  const base = sampleGraph();
  const currentProfile = {
    ...standardProfile,
    maxReviewRounds: 2,
    haltOnRepeatedError: true,
    roles: {
      ...DEFAULT_ORCHESTRATION_PROFILE.roles,
      reviewer: {
        ...DEFAULT_ORCHESTRATION_PROFILE.roles.reviewer,
        modelId: "new-reviewer-model"
      }
    }
  };
  const currentGraph = {
    ...base,
    nodes: base.nodes.map(node => {
      if (node.role === "reviewer") return { ...node, modelId: "new-reviewer-model" };
      if (node.role === "frontend") return { ...node, prompt: "当前前端要求" };
      return node;
    })
  };
  const oldProfile = {
    ...currentProfile,
    maxReviewRounds: 3,
    haltOnRepeatedError: false,
    roles: {
      ...currentProfile.roles,
      reviewer: { ...currentProfile.roles.reviewer, modelId: "old-reviewer-model" }
    }
  };
  const oldGraph = {
    ...currentGraph,
    nodes: currentGraph.nodes.map(node => {
      if (node.role === "reviewer") return { ...node, modelId: "old-reviewer-model" };
      if (node.role === "frontend") return { ...node, prompt: "旧前端要求" };
      return node;
    })
  };
  const timed = (graph, profile, id, status, createdMinute, durationSeconds, stages = []) => {
    const createdAt = new Date(Date.UTC(2026, 11, 15, 9, createdMinute)).toISOString();
    return sampleRun(graph, {
      id,
      status,
      profileSnapshot: profile,
      stages,
      createdAt,
      updatedAt: new Date(Date.parse(createdAt) + durationSeconds * 1000).toISOString()
    });
  };
  const reworked = sampleRun(undefined, { stages: [stageFactory()({ phase: "fixing", role: "frontend" })] }).stages;
  const currentRuns = [
    timed(currentGraph, currentProfile, "cur-1", "completed", 0, 20, reworked),
    timed(currentGraph, currentProfile, "cur-2", "completed", 5, 40),
    timed(currentGraph, currentProfile, "cur-3", "halted", 10, 10)
  ];
  const oldRuns = [
    timed(oldGraph, oldProfile, "old-1", "completed", 15, 60),
    timed(oldGraph, oldProfile, "old-2", "failed", 20, 15)
  ];
  const runs = [...currentRuns, ...oldRuns];
  const selected = sampleRun(currentGraph, { id: "selected", status: "reviewing", profileSnapshot: currentProfile });

  const groups = workflowRuleVersionGroups(selected, runs);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].current, true);
  assert.equal(groups[0].version, workflowRuleVersion(selected));
  assert.equal(groups[0].entries.length, 3);
  assert.equal(groups[0].verifiedDeliveries, 0);
  assert.equal(groups[0].legacyUnverified, 2);
  assert.equal(groups[0].reworked, 1);
  assert.equal(groups[0].medianMs, null);
  assert.equal(groups[1].current, false);
  assert.equal(groups[1].version, workflowRuleVersion(oldRuns[0]));
  assert.equal(groups[1].entries.length, 2);
  assert.equal(groups[1].verifiedDeliveries, 0);
  assert.equal(groups[1].legacyUnverified, 1);
  assert.equal(groups[1].medianMs, null);

  const comparison = compareWorkflowRuleVersions(selected, runs);
  assert.equal(comparison.current.version, workflowRuleVersion(selected));
  assert.equal(comparison.other.version, workflowRuleVersion(oldRuns[0]));
  const difference = label => comparison.differences.find(item => item.label === label);
  assert.equal(difference("最大审测轮次").current, "2 轮");
  assert.equal(difference("最大审测轮次").other, "3 轮");
  assert.equal(difference("重复问题熔断").current, "开启");
  assert.equal(difference("重复问题熔断").other, "关闭");
  assert.equal(difference("审测角色 · 模型").current, "new-reviewer-model");
  assert.equal(difference("审测角色 · 模型").other, "old-reviewer-model");
  assert.equal(difference("前端角色 · 补充要求").current, "当前前端要求");
  assert.equal(difference("前端角色 · 补充要求").other, "旧前端要求");
  assert.equal(
    compareWorkflowRuleVersions(selected, currentRuns),
    null
  );
});

test("首次通过的实际路径与试运行一致，专项汇总包含次数、耗时和结论", () => {
  const graph = sampleGraph();
  const makeStage = stageFactory();
  const run = sampleRun(graph, {
    stages: [
      makeStage({
        phase: "planning",
        role: "planner",
        trigger: "根据任务需求制定方案",
        durationMs: 100
      }),
      makeStage({
        phase: "implementing",
        role: "frontend",
        trigger: "规划已获批准，开始实现",
        durationMs: 120
      }),
      makeStage({
        phase: "implementing",
        role: "backend",
        trigger: "规划已获批准，开始实现",
        durationMs: 130
      }),
      makeStage({
        nodeId: "check-doc",
        summary: "【文档检查 · 通过】文档与行为一致",
        reviewPassed: true,
        trigger: "实现阶段已结束，开始只读检查",
        durationMs: 150
      }),
      makeStage({
        summary: "【综合审测 · 通过】可以交付",
        reviewPassed: true,
        trigger: "文档检查 已提交结果",
        durationMs: 200
      })
    ],
    reviews: [{
      round: 1,
      passed: true,
      summary: "文档通过，综合审测通过",
      issues: [],
      finishedAt: "2026-12-15T10:00:01.000Z"
    }]
  });

  const diagnosis = diagnoseWorkflowRun(run, { scenario: "pass" });
  assert.deepEqual(diagnosis.expectedPath, [
    "规划",
    "人工确认",
    "前端、后端实现",
    "汇总改动",
    "文档检查",
    "审测 1",
    "交付"
  ]);
  assert.deepEqual(diagnosis.actualPath, diagnosis.expectedPath);
  assert.equal(diagnosis.deviations, 0);
  assert.equal(diagnosis.expectedSteps.every(step => step.status === "matched"), true);
  assert.equal(diagnosis.actualSteps.every(step => step.status === "matched"), true);
  assert.equal(diagnosis.notes[0].tone, "ok");
  assert.equal(diagnosis.notes[0].title, "与试运行假设一致");
  assert.deepEqual(diagnosis.checks, [{
    nodeId: "check-doc",
    title: "文档检查",
    executions: 1,
    rounds: [1],
    durationMs: 150,
    result: "passed",
    latestSummary: "文档与行为一致"
  }]);

  const audit = workflowRunAuditMarkdown(run, Date.parse("2026-12-15T10:02:00.000Z"));
  assert.match(audit, /## 运行诊断/u);
  assert.match(audit, /规划 → 人工确认 → 前端、后端实现/u);
  assert.match(audit, /### 耗时拆解/u);
  assert.match(audit, /轨迹累计：输入/u);
  assert.match(audit, /\| 文档检查 \| 通过 \| 1 \| 150 ms \|/u);
});

test("作废的专项结论显示为结论作废，不计作通过或内容未通过", () => {
  const graph = sampleGraph();
  const makeStage = stageFactory();
  const run = sampleRun(graph, {
    stages: [makeStage({
      nodeId: "check-doc",
      round: 1,
      summary: "本轮结论作废：审测期间工作区发生变化",
      reviewPassed: false,
      reviewInvalidated: true
    })]
  });
  const check = summarizeWorkflowChecks(run)[0];
  assert.equal(check.result, "invalidated");
  assert.equal(check.executions, 1);
});

test("专项阻塞触发返工后按前端假设对齐，解释来源、责任方和两轮耗时", () => {
  const graph = sampleGraph();
  const makeStage = stageFactory();
  const run = sampleRun(graph, {
    round: 2,
    profileSnapshot: { ...standardProfile, requirePlanApproval: false, maxReviewRounds: 2 },
    stages: [
      makeStage({ phase: "planning", role: "planner", trigger: "已关闭人工确认，按规划实现" }),
      makeStage({ phase: "implementing", role: "frontend", trigger: "已关闭人工确认，按规划实现" }),
      makeStage({ phase: "implementing", role: "backend", trigger: "已关闭人工确认，按规划实现" }),
      makeStage({
        nodeId: "check-doc",
        round: 1,
        summary: "【文档检查 · 未通过】缺少示例",
        reviewPassed: false,
        durationMs: 80
      }),
      makeStage({
        round: 1,
        summary: "【综合审测 · 未通过】等待修复",
        reviewPassed: false,
        durationMs: 90
      }),
      makeStage({
        phase: "fixing",
        role: "frontend",
        round: 1,
        trigger: "返工依据 · 文档检查 · 缺少示例",
        durationMs: 110
      }),
      makeStage({
        nodeId: "check-doc",
        round: 2,
        summary: "【文档检查 · 通过】示例已补齐",
        reviewPassed: true,
        durationMs: 70
      }),
      makeStage({
        round: 2,
        summary: "【综合审测 · 通过】可以交付",
        reviewPassed: true,
        durationMs: 60
      })
    ],
    reviews: [
      {
        round: 1,
        passed: false,
        summary: "文档检查未通过",
        issues: [{
          id: "check-doc/0/missing-doc",
          severity: "major",
          owner: "frontend",
          summary: "缺少示例",
          sourceTitle: "文档检查"
        }],
        finishedAt: "2026-12-15T10:00:00.500Z"
      },
      {
        round: 2,
        passed: true,
        summary: "通过",
        issues: [],
        finishedAt: "2026-12-15T10:00:01.000Z"
      }
    ]
  });

  const diagnosis = diagnoseWorkflowRun(run, { scenario: "frontend" });
  assert.deepEqual(diagnosis.expectedPath, [
    "规划",
    "前端、后端实现",
    "汇总改动",
    "文档检查",
    "审测 1",
    "前端返工",
    "汇总改动",
    "文档检查",
    "审测 2",
    "交付"
  ]);
  assert.deepEqual(diagnosis.actualPath, diagnosis.expectedPath);
  assert.equal(diagnosis.deviations, 0);
  const rework = diagnosis.notes.find(note => note.title.includes("第 1 轮审测"));
  assert.ok(rework);
  assert.match(rework.detail, /责任分布：前端 1 项/u);
  assert.match(rework.detail, /问题来源：文档检查/u);
  assert.match(rework.detail, /已派发 前端 返工/u);
  assert.doesNotMatch(rework.detail, /缺少示例/u);
  assert.equal(diagnosis.latestReview?.round, 2);
  assert.equal(diagnosis.latestReview?.passed, true);
  assert.equal(diagnosis.checks[0].executions, 2);
  assert.equal(diagnosis.checks[0].durationMs, 150);
  assert.deepEqual(diagnosis.checks[0].rounds, [1, 2]);
  assert.equal(diagnosis.checks[0].result, "passed");
});

test("最近一轮审测问题独立成结构化清单，历史问题说明保持简短", () => {
  const graph = sampleGraph();
  const makeStage = stageFactory();
  const longProblem = "列表接口返回字段与页面约定不一致，导致筛选无法生效，并且分页总数使用了错误的缓存值";
  const run = sampleRun(graph, {
    status: "fixing",
    loopTriggered: true,
    stages: [
      makeStage({
        round: 1,
        summary: "【综合审测 · 未通过】等待修复",
        reviewPassed: false
      })
    ],
    reviews: [{
      round: 1,
      passed: false,
      summary: "需要修复后端接口",
      issues: [
        {
          id: "backend/list",
          severity: "major",
          owner: "backend",
          file: "src/runtime/server.ts",
          summary: longProblem,
          suggestion: "统一字段名并按筛选后的总数分页",
          sourceTitle: "接口审查"
        },
        {
          id: "frontend/loading",
          severity: "minor",
          owner: "frontend",
          summary: "按钮加载态可以更明显"
        }
      ],
      finishedAt: "2026-12-15T10:00:02.000Z"
    }]
  });

  const diagnosis = diagnoseWorkflowRun(run);
  assert.equal(diagnosis.latestReview?.issueSummary.actionable, 1);
  assert.equal(diagnosis.latestReview?.issueSummary.minor, 1);
  assert.equal(diagnosis.latestReview?.issues[0].file, "src/runtime/server.ts");
  assert.equal(diagnosis.latestReview?.issues[0].suggestion, "统一字段名并按筛选后的总数分页");
  const note = diagnosis.notes.find(item => item.title.includes("第 1 轮审测"));
  assert.ok(note);
  assert.match(note.detail, /后端 1 项/u);
  assert.doesNotMatch(note.detail, new RegExp(longProblem, "u"));
  assert.match(note.detail, /单独列在本轮审测问题单/u);
});

test("耗时拆解按墙钟合并并行阶段，并单列阶段外与轨迹累计", () => {
  const graph = sampleGraph();
  const run = sampleRun(graph, {
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:00:10.000Z",
    stages: [
      {
        id: "frontend",
        phase: "implementing",
        role: "frontend",
        round: 1,
        harnessId: "creaone-native",
        modelId: "primary",
        status: "completed",
        summary: "完成",
        startedAt: "2026-12-15T10:00:00.000Z",
        finishedAt: "2026-12-15T10:00:04.000Z",
        traces: [
          {
            id: "frontend-model",
            lane: "model",
            title: "模型",
            status: "ok",
            startedAt: "2026-12-15T10:00:00.000Z",
            finishedAt: "2026-12-15T10:00:01.000Z",
            durationMs: 1000
          }
        ]
      },
      {
        id: "backend",
        phase: "implementing",
        role: "backend",
        round: 1,
        harnessId: "creaone-native",
        modelId: "primary",
        status: "completed",
        summary: "完成",
        startedAt: "2026-12-15T10:00:01.000Z",
        finishedAt: "2026-12-15T10:00:05.000Z",
        traces: [
          {
            id: "backend-model",
            lane: "model",
            title: "模型",
            status: "ok",
            startedAt: "2026-12-15T10:00:01.000Z",
            finishedAt: "2026-12-15T10:00:03.000Z",
            durationMs: 2000
          },
          {
            id: "backend-tool",
            lane: "tool",
            title: "run_shell",
            status: "ok",
            startedAt: "2026-12-15T10:00:03.000Z",
            finishedAt: "2026-12-15T10:00:03.500Z",
            durationMs: 500
          }
        ]
      },
      {
        id: "review",
        phase: "reviewing",
        role: "reviewer",
        round: 1,
        harnessId: "creaone-native",
        modelId: "primary",
        status: "completed",
        summary: "通过",
        startedAt: "2026-12-15T10:00:06.000Z",
        finishedAt: "2026-12-15T10:00:08.000Z",
        traces: []
      }
    ]
  });

  const timing = workflowRunTiming(run, Date.parse("2026-12-15T10:00:20.000Z"));
  assert.equal(timing.totalMs, 10_000);
  assert.equal(timing.coveredMs, 7_000);
  assert.equal(timing.unattributedMs, 3_000);
  assert.equal(timing.cumulativeStageMs, 10_000);
  assert.equal(timing.overlapMs, 3_000);
  assert.equal(timing.phases.find(item => item.phase === "implementing")?.coveredMs, 5_000);
  assert.equal(timing.phases.find(item => item.phase === "implementing")?.cumulativeMs, 8_000);
  assert.equal(timing.phases.find(item => item.phase === "reviewing")?.coveredMs, 2_000);
  assert.deepEqual(timing.traces, {
    count: 3,
    inputMs: 0,
    modelMs: 3_000,
    toolMs: 500,
    cumulativeMs: 3_500
  });
  assert.equal(timing.slowestStages[0].durationMs, 4_000);
});

test("重叠的模型与工具轨迹不抬高运行总耗时或阶段外耗时", () => {
  const graph = sampleGraph();
  const run = sampleRun(graph, {
    createdAt: "2026-12-15T10:00:00.000Z",
    updatedAt: "2026-12-15T10:05:00.000Z",
    stages: [
      {
        id: "worker",
        phase: "implementing",
        role: "frontend",
        round: 1,
        harnessId: "codex",
        modelId: "gpt-test",
        status: "completed",
        summary: "完成",
        startedAt: "2026-12-15T10:00:00.000Z",
        finishedAt: "2026-12-15T10:05:00.000Z",
        traces: [
          {
            id: "model-overlap",
            lane: "model",
            title: "模型流式输出",
            status: "ok",
            startedAt: "2026-12-15T10:00:00.000Z",
            finishedAt: "2026-12-15T10:04:00.000Z",
            durationMs: 240_000
          },
          {
            id: "tool-overlap",
            lane: "tool",
            title: "run_shell",
            status: "ok",
            startedAt: "2026-12-15T10:00:00.000Z",
            finishedAt: "2026-12-15T10:04:00.000Z",
            durationMs: 240_000
          }
        ]
      }
    ]
  });

  const timing = workflowRunTiming(run);
  assert.equal(timing.totalMs, 300_000);
  assert.equal(timing.coveredMs, 300_000);
  assert.equal(timing.unattributedMs, 0);
  assert.equal(timing.overlapMs, 0);
  assert.equal(timing.traces.modelMs, 240_000);
  assert.equal(timing.traces.toolMs, 240_000);
  assert.equal(timing.traces.cumulativeMs, 480_000);
});

test("偏差解释区分基准未发生与实际新增，并统计自动重试和手动重跑", () => {
  const graph = sampleGraph();
  const makeStage = stageFactory();
  const run = sampleRun(graph, {
    stages: [
      makeStage({
        phase: "planning",
        role: "planner",
        status: "failed",
        summary: "输出为空",
        trigger: "根据任务需求制定方案"
      }),
      makeStage({
        phase: "planning",
        role: "planner",
        trigger: "上次执行失败或输出无效，自动重试"
      }),
      makeStage({
        phase: "implementing",
        role: "frontend",
        trigger: "规划已获批准，开始实现"
      }),
      makeStage({
        phase: "implementing",
        role: "backend",
        trigger: "规划已获批准，开始实现"
      }),
      makeStage({
        nodeId: "check-doc",
        summary: "【文档检查 · 通过】正常",
        reviewPassed: true
      }),
      makeStage({
        summary: "【综合审测 · 通过】正常",
        reviewPassed: true
      }),
      makeStage({
        summary: "【综合审测 · 通过】手动重跑",
        reviewPassed: true,
        trigger: "手动重跑审测 · 直接审查当前工作区"
      })
    ],
    reviews: [{ round: 1, passed: true, summary: "通过", issues: [], finishedAt: "2026-12-15T10:00:02.000Z" }]
  });

  assert.deepEqual(buildActualWorkflowPath(run), [
    "规划",
    "自动重试 · 规划",
    "人工确认",
    "前端、后端实现",
    "汇总改动",
    "文档检查",
    "审测 1",
    "手动重跑 · 审测 1",
    "交付"
  ]);

  const diagnosis = diagnoseWorkflowRun(run, { scenario: "contract" });
  assert.ok(diagnosis.deviations > 0);
  assert.equal(diagnosis.retryCount, 1);
  assert.equal(diagnosis.manualRerunCount, 1);
  assert.match(diagnosis.notes[0].detail, /试运行假设会在「契约冲突，停止」结束/u);
  assert.match(diagnosis.notes.find(note => note.title.includes("自动重试")).detail, /规划/u);
  assert.match(diagnosis.notes.find(note => note.title.includes("手动重跑")).detail, /审测 1/u);
  assert.deepEqual(summarizeWorkflowChecks(run).map(check => check.executions), [1]);
});

test("进行中的运行保留待执行步骤，历史缺图回退到实际路径", () => {
  const graph = sampleGraph();
  const makeStage = stageFactory();
  const active = sampleRun(graph, {
    status: "implementing",
    currentPhase: "implementing",
    profileSnapshot: { ...DEFAULT_ORCHESTRATION_PROFILE, requirePlanApproval: false },
    stages: [
      makeStage({ phase: "planning", role: "planner", trigger: "已关闭人工确认，按规划实现" }),
      makeStage({ phase: "implementing", role: "frontend", status: "running", trigger: "已关闭人工确认，按规划实现" })
    ]
  });
  const running = diagnoseWorkflowRun(active, { scenario: "pass", nowMs: Date.parse("2026-12-15T10:05:00.000Z") });
  assert.equal(running.deviations, 0);
  assert.equal(running.expectedSteps.some(step => step.status === "pending"), true);
  assert.equal(running.expectedSteps.some(step => step.status === "missing"), false);
  assert.equal(running.notes[0].title, "运行进行中");

  const legacy = sampleRun(undefined, { graphSnapshot: undefined, stages: [] });
  const fallback = diagnoseWorkflowRun(legacy);
  assert.deepEqual(fallback.expectedPath, []);
  assert.deepEqual(fallback.actualPath, ["交付"]);
  assert.equal(fallback.notes[0].title, "缺少编排图快照");
  assert.equal(availableTrialScenarios(legacy).some(item => item.id === "revise"), true);
  const reviewOnly = sampleRun(graph, { mode: "review_only", profileSnapshot: { ...DEFAULT_ORCHESTRATION_PROFILE, requirePlanApproval: true } });
  assert.equal(availableTrialScenarios(reviewOnly).some(item => item.id === "revise"), false);
});

test("审批汇总按结构化记录去重，并进入诊断说明和 Markdown 导出", () => {
  const graph = sampleGraph();
  const makeStage = stageFactory();
  const trace = (id, outcome, reason) => ({
    id,
    lane: "tool",
    title: "审批记录",
    status: outcome.includes("deny") || outcome.includes("reject") ? "error" : "ok",
    startedAt: "2026-12-15T10:00:00.000Z",
    finishedAt: "2026-12-15T10:00:00.000Z",
    durationMs: 0,
    approvalAudit: {
      applicant: "frontend",
      workerTaskId: "task-1",
      toolName: "run_shell",
      outcome,
      reason
    }
  });
  const run = sampleRun(graph, {
    stages: [
      makeStage({
        phase: "implementing",
        role: "frontend",
        traces: [
          trace("approval-1", "guided", "动态探查改用结构化工具"),
          trace("approval-2", "manual_allow", "用户允许运行未授权验证"),
          trace("approval-1", "guided", "动态探查改用结构化工具")
        ]
      })
    ]
  });
  const summary = summarizeWorkflowApprovals(run);
  assert.deepEqual(summary, {
    total: 2,
    manual: 1,
    automated: 1,
    denied: 0,
    guided: 1,
    reasons: [
      { reason: "动态探查改用结构化工具", count: 1 },
      { reason: "用户允许运行未授权验证", count: 1 }
    ]
  });
  const diagnosis = diagnoseWorkflowRun(run);
  assert.match(diagnosis.notes.find(note => note.title.includes("审批与自动处理")).detail, /人工确认 1 次/u);
  const markdown = workflowRunAuditMarkdown(run);
  assert.match(markdown, /### 审批与自动处理/u);
  assert.match(markdown, /动态探查改用结构化工具/u);
});
