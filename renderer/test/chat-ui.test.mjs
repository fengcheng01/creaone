/**
 * 对话区审批折叠与消息编辑预览纯逻辑单测
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  findChatMessages,
  timelineTimestamps,
  formatCharCount,
  formatResolvedApprovalsSummary,
  formatToolDisplayName,
  partitionApprovals,
  resolveApprovalStatusLabel,
  summarizeEditTargetPreview,
  summarizeTrace,
  summarizeToolArgs
} from "../src/utils/chatUi.ts";

function makeApproval(overrides = {}) {
  return {
    approvalId: "appr-1",
    callId: "call-1",
    toolName: "run_shell",
    riskLevel: "L3",
    title: "允许执行终端命令？",
    detail: "",
    commandOrPath: "node -v",
    status: "pending",
    ...overrides
  };
}

test("partitionApprovals 能准确拆分 pending 与 resolved 并保持原始顺序与计数", () => {
  const empty = partitionApprovals([]);
  assert.deepEqual(empty.pending, []);
  assert.deepEqual(empty.resolved, []);
  assert.deepEqual(empty.counts, { allowOnce: 0, allowSession: 0, rejected: 0, timedOut: 0, cancelled: 0 });

  const mixed = [
    makeApproval({ approvalId: "a1", status: "allow_once" }),
    makeApproval({ approvalId: "a2", status: "pending" }),
    makeApproval({ approvalId: "a3", status: "allow_session", riskLevel: "L2" }),
    makeApproval({ approvalId: "a4", status: "reject" }),
    makeApproval({ approvalId: "a5", status: "allow_once" }),
    makeApproval({ approvalId: "a6", status: "pending" })
  ];

  const partitioned = partitionApprovals(mixed);
  assert.deepEqual(
    partitioned.pending.map((item) => item.approvalId),
    ["a2", "a6"]
  );
  assert.deepEqual(
    partitioned.resolved.map((item) => item.approvalId),
    ["a1", "a3", "a4", "a5"]
  );
  assert.deepEqual(partitioned.counts, {
    allowOnce: 2,
    allowSession: 1,
    rejected: 1,
    timedOut: 0,
    cancelled: 0
  });
});

test("formatResolvedApprovalsSummary 按各决议状态动态输出中文汇总", () => {
  assert.equal(formatResolvedApprovalsSummary([]), "");

  const onlyOnce = [
    makeApproval({ approvalId: "a1", status: "allow_once" }),
    makeApproval({ approvalId: "a2", status: "allow_once" })
  ];
  assert.equal(
    formatResolvedApprovalsSummary(onlyOnce),
    "✓ 已处理 2 项审批（允许本次 2）"
  );

  const combined = [
    makeApproval({ approvalId: "a1", status: "allow_once" }),
    makeApproval({ approvalId: "a2", status: "allow_session" }),
    makeApproval({ approvalId: "a3", status: "reject" })
  ];
  assert.equal(
    formatResolvedApprovalsSummary(combined),
    "✓ 已处理 3 项审批（允许本次 1 · 本会话放行 1 · 已拒绝 1）"
  );
});

test("resolveApprovalStatusLabel 返回准确的中文状态徽章", () => {
  assert.equal(resolveApprovalStatusLabel("allow_once"), "✓ 已允许本次");
  assert.equal(resolveApprovalStatusLabel("allow_session"), "✓ 已在本会话放行");
  assert.equal(resolveApprovalStatusLabel("reject"), "✕ 已拒绝执行");
  assert.equal(resolveApprovalStatusLabel("pending"), "等待确认");
});

test("summarizeEditTargetPreview 压缩空白并按长度安全截断", () => {
  assert.equal(summarizeEditTargetPreview("  你好\n  世界  "), "你好 世界");
  const longText = "这是一段非常长而且包含多行\n换行的任务指令文本，用于测试预览截断长度上限是否正确。";
  const preview = summarizeEditTargetPreview(longText, 12);
  assert.equal(preview.endsWith("…"), true);
  assert.equal(preview.length, 13);
});

test("formatToolDisplayName、formatCharCount 与 summarizeToolArgs 规范精简显示", () => {
  assert.equal(
    formatToolDisplayName("mcp__2f71fa41-cb81-4003-820a-6f61163871d8__get_file_text_by_path"),
    "MCP · get_file_text_by_path"
  );
  assert.equal(formatToolDisplayName("search_text"), "search_text");

  assert.equal(formatCharCount(640), "640 字");
  assert.equal(formatCharCount(12500), "1.3 万字");

  assert.equal(summarizeToolArgs({}), "");
  assert.equal(
    summarizeToolArgs({ path: "src/main.ts", startLine: 1, endLine: 20 }),
    "path: src/main.ts"
  );
  const longSummary = summarizeToolArgs({
    command: "git log --oneline --decorate --graph --all --grep=feature-abcdefghijklmnopqrstuvwxyz-1234567890"
  }, 24);
  assert.equal(longSummary.endsWith("…"), true);
  assert.equal(longSummary.length, 25);
});

test("临时回复和审批保持在当前用户消息之后，不能用数组序号和毫秒时间戳混排", () => {
  const first = "2026-01-01T00:01:00Z";
  const second = "2026-01-01T00:02:00Z";
  const stamps = timelineTimestamps([
    { createdAt: first }, {}, { createdAt: "invalid" }, { createdAt: second }, {}, { createdAt: first }
  ]);
  assert.deepEqual(stamps, [first, first, first, second, second, second].map(Date.parse));
});

test("会话内查找从最新消息返回命中片段，排除系统、思考和折叠进度", () => {
  const progress = "正在分析隐藏内容。\n\n";
  const entries = [
    { id: "one", role: "user", content: "查找 ReadMe" },
    { id: "two", role: "assistant", reasoning: "隐藏内容", answerStart: progress.length,
      content: progress + "很长的开头".repeat(90) + "README.md 已更新。" },
    { id: "three", role: "system", content: "README 系统消息" },
    { id: "four", role: "assistant", reasoning: "隐藏内容", content: "" }
  ];
  assert.deepEqual(findChatMessages(entries, "  readme ").map(item => item.id), ["two", "one"]);
  assert.deepEqual(findChatMessages(entries, "隐藏内容"), []);
  assert.deepEqual(findChatMessages(entries, "", 1).map(item => item.id), ["two"]);
  assert.match(findChatMessages(entries, "README", 1)[0].excerpt, /^….+README\.md/u);
  const [match] = findChatMessages([{ id: "doc", role: "assistant", content: "## 说明\n\n核对 **README**" }], "readme");
  assert.equal(match.excerpt, "说明 核对 README");
  assert.equal(match.excerpt.slice(match.hit, match.hit + match.length), "README");
});

test("并发工具与子代理按首次出现排序，结束顺序和重复上报不影响时间线", async () => {
  const { projectEventsToChatEntries } = await import("../src/utils/harness.ts");
  const events = [
    ["turn_started", {}],
    ["tool_call", { callId: "first", toolName: "spawn_subagent" }],
    ["subagent_started", { subagentId: "child" }],
    ["subagent_started", { subagentId: "other" }],
    ["tool_call", { callId: "second", toolName: "read_file" }],
    ["subagent_started", { subagentId: "child" }],
    ["tool_result", { callId: "second", ok: true }],
    ["subagent_completed", { subagentId: "other", ok: false }],
    ["subagent_completed", { subagentId: "child", ok: true }],
    ["tool_result", { callId: "first", ok: true }],
    ["subagent_completed", { subagentId: "late", ok: true }],
    ["turn_completed", {}]
  ].map(([type, payload], seq) => ({
    type, id: String(seq), seq, role: "system", payload: { turnId: "turn", ...payload },
    createdAt: "2026-12-15T10:00:00Z"
  }));
  const [entry] = projectEventsToChatEntries(events.reverse(), []);
  const trace = summarizeTrace(entry.toolCalls, entry.subagents, false);
  assert.deepEqual(trace.steps.map(step => step.callId ?? step.subagentId), ["first", "child", "other", "second", "late"]);
  assert.deepEqual(trace.marks, ["done", "done", "error", "done", "done"]);
  assert.equal(trace.issues, 1);
});

test("执行摘要仅统计真实结果，同时标明并行、失败、中断与待确认", () => {
  const done = { status: "done", toolName: "list_dir" };
  const tools = [done, { status: "running", toolName: "read_file" }, { status: "error", toolName: "search_text" }];
  const agents = [{ status: "running" }, { status: "interrupted" }];
  assert.equal(summarizeTrace([], undefined, false), null);
  assert.equal(summarizeTrace(tools, agents, true).state, "waiting");
  const active = summarizeTrace(tools, agents, false);
  assert.equal(active.label, "正在读取文件");
  assert.equal(active.details, "2 项进行中 · 已完成 1 步 · 1 项失败 · 1 项中断 · 2 个子代理");
  assert.equal(summarizeTrace([done], [{ status: "error" }], false).state, "error");
  assert.equal(summarizeTrace([], [agents[1]], false).state, "interrupted");
  const completed = summarizeTrace(Array(100).fill(done), [], false);
  assert.equal(completed.label, "已完成 100 步");
  assert.equal(completed.marks.length, 10);
});

test("过程可折叠，历史回放保留分界，不折叠中止、代码或无明确结论的正文", async () => {
  const { splitAssistantOutput } = await import("../src/utils/chatUi.ts");
  const { projectEventsToChatEntries } = await import("../src/utils/harness.ts");
  const progress = "先检查。\n\n开始修改。\n\n正在验证。";
  const answer = "已完成修改。\n\n- 文件 A\n- 文件 B";
  const content = progress + "\n\n" + answer;
  const entry = { content, finishReason: "stop", toolCalls: [{}, {}, {}] };
  assert.deepEqual(splitAssistantOutput(entry), { progress, answer });
  assert.equal(splitAssistantOutput({ ...entry, finishReason: "aborted" }).answer, content);
  assert.equal(splitAssistantOutput({ ...entry, content: "~~~text\n" + content, answerStart: 12 }).progress, "");
  assert.equal(splitAssistantOutput({ ...entry, content: progress }).progress, "");
  const [restored] = projectEventsToChatEntries(["turn_started", "assistant_message", "turn_completed"].map((type, seq) =>
    ({ type, seq, payload: { turnId: "turn", content, ...(seq === 2 && { answerStart: progress.length }) } })));
  assert.deepEqual(splitAssistantOutput(restored), { progress, answer });
});
