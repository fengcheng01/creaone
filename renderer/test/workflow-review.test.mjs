import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyWorkflowToolOperation,
  parseWorkflowReviewOutput,
  summarizeWorkflowReviewIssues,
  toWorkflowReviewIssueView,
  workflowIssueBlockingLabel,
  workflowIssueImpactLabel,
  workflowIssueLocation,
  workflowTraceOperationKind
} from "../../common/workflow-review.ts";

test("审测输出解析兼容 JSON 围栏并把未知字段降级为可读问题", () => {
  const parsed = parseWorkflowReviewOutput([
    "已完成只读审查，结论如下。",
    "```json",
    JSON.stringify({
      passed: false,
      summary: "后端接口与页面契约不一致",
      issues: [
        {
          id: "issue-1",
          severity: "blocker",
          owner: "backend",
          file: "src/OrderService.java",
          summary: "listUserOptions 返回字段与页面约定不一致",
          suggestion: "按接口契约返回 displayName"
        },
        {
          id: "issue-2",
          severity: "unexpected",
          owner: "designer",
          summary: "按钮缺少加载态"
        },
        { id: "empty", severity: "minor", owner: "frontend", summary: " " }
      ]
    }),
    "```"
  ].join("\n"));

  assert.ok(parsed);
  assert.equal(parsed.passed, false);
  assert.equal(parsed.issues.length, 2);
  assert.deepEqual(parsed.issues[1], {
    id: "issue-2",
    severity: "unknown",
    owner: "unknown",
    summary: "按钮缺少加载态"
  });
  const summary = summarizeWorkflowReviewIssues(parsed.issues);
  assert.equal(summary.total, 2);
  assert.equal(summary.actionable, 1);
  assert.equal(summary.blocker, 1);
  assert.equal(summary.major, 0);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.owners.find(item => item.owner === "backend")?.count, 1);
});

test("失败工具按真实子命令和结构化动作分类，不从标题或日志猜测", () => {
  const shell = (command, toolName = "run_shell") =>
    classifyWorkflowToolOperation(toolName, { command });

  assert.equal(shell("npm install --no-audit"), "install");
  assert.equal(shell("npm --prefix test install"), "install");
  assert.equal(shell("pnpm add react"), "install");
  assert.equal(shell("npm run build"), "build");
  assert.equal(shell("pnpm --filter web run build:client"), "build");
  assert.equal(shell("mvn -B -DskipITs=false clean test"), "test");
  assert.equal(shell("mvn -B test-compile"), "build");
  assert.equal(shell("npm test -- --runInBand"), "test");
  assert.equal(shell("python -m pytest -q"), "test");
  assert.equal(shell("powershell -Command \"npm run build\""), "build");
  assert.equal(shell("cd renderer && npm run test:unit"), "test");
  assert.equal(shell("git diff --stat"), "other");
  assert.equal(shell("custom-verifier --check"), "unknown");
  assert.equal(shell("npm install && npm run build"), "unknown");
  assert.equal(classifyWorkflowToolOperation("run_project_action", { actionId: "compile" }), "build");
  assert.equal(classifyWorkflowToolOperation("run_project_action", { action_id: "test_class" }), "test");
  assert.equal(classifyWorkflowToolOperation("run_project_action", { actionId: "npm_ci" }), "install");
  assert.equal(classifyWorkflowToolOperation("run_project_action", { actionId: "npm_build" }), "build");
  assert.equal(classifyWorkflowToolOperation("run_project_action", { action_id: "npm_test" }), "test");
  assert.equal(classifyWorkflowToolOperation("read_file", { path: "src/main/App.tsx" }), "other");
  assert.equal(classifyWorkflowToolOperation("custom_mcp", { title: "run tests" }), "unknown");
  assert.equal(workflowTraceOperationKind({}), "unknown");
  assert.equal(workflowTraceOperationKind({ operationKind: "build" }), "build");
});

test("审测问题带位置、证据与影响，并按严重级别标明是否阻塞交付", () => {
  const parsed = parseWorkflowReviewOutput(JSON.stringify({
    passed: false,
    summary: "存在两处问题",
    issues: [
      {
        id: "block-1", severity: "blocker", owner: "backend", impact: "contract",
        file: "src/OrderService.java", line: 88, evidence: "public List<String> listOptions() { … }",
        summary: "接口返回类型与契约不一致"
      },
      { id: "minor-1", severity: "minor", owner: "frontend", summary: "按钮间距不一致" }
    ],
  }));
  assert.equal(parsed.issues[0].line, 88);
  assert.equal(parsed.issues[0].evidence, "public List<String> listOptions() { … }");
  assert.equal(parsed.issues[0].impact, "contract");
  // 行号不是正整数、证据为空时不带入，界面如实显示未标明。
  assert.equal("line" in parsed.issues[1], false);
  assert.equal("evidence" in parsed.issues[1], false);
  assert.equal(workflowIssueLocation(parsed.issues[0]), "src/OrderService.java:88");
  assert.equal(workflowIssueLocation(parsed.issues[1]), "位置未标明");
  assert.deepEqual([
    workflowIssueBlockingLabel("blocker"), workflowIssueBlockingLabel("major"), workflowIssueBlockingLabel("minor"),
    workflowIssueBlockingLabel("unknown")
  ], ["阻塞交付", "须处理", "不阻塞", "待分级"]);
  assert.deepEqual([
    workflowIssueImpactLabel("style"), workflowIssueImpactLabel("behavior"), workflowIssueImpactLabel("contract"),
    workflowIssueImpactLabel("unknown"), workflowIssueImpactLabel(undefined)
  ], ["仅样式", "影响运行行为", "影响接口契约", "影响面未标明", "影响面未标明"]);
  assert.equal(toWorkflowReviewIssueView({ line: 0, line2: 3, evidence: "  ", summary: "x" }).line, undefined);
});
