import assert from "node:assert/strict";
import test from "node:test";
import {
  isWorkflowTestTrace,
  parseWorkflowReviewOutput,
  summarizeWorkflowReviewIssues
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

test("失败工具只在展示层标记测试相关记录，不改变任务状态", () => {
  assert.equal(isWorkflowTestTrace({ title: "run_shell", payload: "mvn -q -DskipITs=false test" }), true);
  assert.equal(isWorkflowTestTrace({ title: "run_shell", payload: "npm run test:unit" }), true);
  assert.equal(isWorkflowTestTrace({ title: "run_shell", payload: "python -m pytest -q" }), true);
  assert.equal(isWorkflowTestTrace({ title: "run_shell", payload: "运行测试并收集 Surefire 报告" }), true);
  assert.equal(isWorkflowTestTrace({ title: "read_file", payload: "src/main/App.tsx" }), false);
  assert.equal(isWorkflowTestTrace({ title: "run_shell", payload: "git diff --stat" }), false);
});
