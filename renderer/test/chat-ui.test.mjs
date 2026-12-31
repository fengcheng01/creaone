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
  settleEndedTurnTraces,
  summarizeEditTargetPreview,
  summarizeTrace,
  formatStepTime,
  recoveryDraft,
  buildRetrySourceMap,
  summarizeToolArgs
} from "../src/utils/chatUi.ts";
import { projectEventsToChatEntries } from "../src/utils/harness.ts";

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

test("会话内查找从最新消息返回命中片段，保留全部正文并排除系统与思考", () => {
  const progress = "正在分析前置说明。\n\n";
  const entries = [
    { id: "one", role: "user", content: "查找 ReadMe" },
    { id: "two", role: "assistant", reasoning: "仅思考内容", answerStart: progress.length,
      content: progress + "很长的开头".repeat(90) + "README.md 已更新。" },
    { id: "three", role: "system", content: "README 系统消息" },
    { id: "four", role: "assistant", reasoning: "仅思考内容", content: "" }
  ];
  assert.deepEqual(findChatMessages(entries, "  readme ").map(item => item.id), ["two", "one"]);
  assert.deepEqual(findChatMessages(entries, "前置说明").map(item => item.id), ["two"]);
  assert.deepEqual(findChatMessages(entries, "仅思考内容"), []);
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

test("补充归入同轮助手卡片，可按用户指令检索，不额外创建轮次", async () => {
  const { projectEventsToChatEntries } = await import("../src/utils/harness.ts");
  const entries = projectEventsToChatEntries(["user_message", "turn_started", "turn_instruction", "assistant_message"].map(
    (type, seq) => ({ type, seq, role: type === "turn_instruction" ? "user" : "system",
      payload: { turnId: "a", id: "b", content: ["任务", "", "只列名称", "已完成"][seq] } })), []);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[1].instructions, [{ id: "b", content: "只列名称" }]);
  assert.equal(entries[1].content, "已完成");
  const [match] = findChatMessages(entries, "名称");
  assert.equal(match.id, entries[1].id);
  assert.equal(match.role, "user");
});

test("步骤耗时忽略无效样本和执行中的步骤，保留原始序号", () => {
  const steps = [0, 50, NaN, -1, undefined, 1200, 9000].map((durationMs, i) =>
    ({ status: i === 6 ? "running" : "done", durationMs, toolName: "list_dir" }));
  assert.deepEqual(summarizeTrace(steps, [], false).timing, { count: 3, longestStep: 6, longestMs: 1200, totalMs: 1250 });
  assert.equal(summarizeTrace(steps.slice(2, 5), [], false).timing, null);
  assert.equal(formatStepTime(1250), "1.3 秒");
  assert.equal(formatStepTime(66000), "1 分 6 秒");
  assert.equal(formatStepTime(0), "0 ms");
});

test("恢复草稿只引用异常序号和已知动作，不带入参数、输出、外部名称或子代理原文", () => {
  const draft = recoveryDraft([{ status: "done", toolName: "write_file" },
    { status: "error", toolName: "run_shell", args: { command: "private" }, summary: "private" },
    { status: "interrupted", task: "private", role: "private" },
    { status: "error", toolName: "private", output: "private" }]);
  assert.match(draft, /第 2 步（执行命令，失败）.*第 3 步（子代理调研，中断）.*第 4 步（工具调用，失败）/u);
  assert.doesNotMatch(draft, /private|写入文件/u);
  assert.equal(recoveryDraft([{ status: "running" }]), "");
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

test("手动停止后收敛仍在运行的步骤，不继续显示正在执行", async () => {
  const { projectEventsToChatEntries } = await import("../src/utils/harness.ts");
  const events = [
    ["turn_started", {}],
    ["tool_call", { callId: "done", toolName: "read_file" }],
    ["tool_result", { callId: "done", toolName: "read_file", ok: true, durationMs: 120 }],
    ["tool_call", { callId: "shell-a", toolName: "run_shell" }],
    ["tool_call", { callId: "shell-b", toolName: "run_shell" }],
    ["tool_call", { callId: "shell-c", toolName: "run_shell" }],
    ["subagent_started", { subagentId: "review", task: "检查边界" }],
    ["turn_completed", { finishReason: "aborted" }]
  ].map(([type, payload], seq) => ({
    type, id: String(seq), seq, role: "system", payload: { turnId: "turn", ...payload },
    createdAt: "2026-12-15T10:00:00Z"
  }));
  const [entry] = projectEventsToChatEntries(events, []);
  assert.deepEqual(entry.toolCalls.map((step) => step.status), ["done", "interrupted", "interrupted", "interrupted"]);
  assert.equal(entry.subagents?.[0].status, "interrupted");
  const trace = summarizeTrace(entry.toolCalls, entry.subagents, false);
  assert.equal(trace.state, "interrupted");
  assert.equal(trace.details, "已完成 1 步 · 4 项中断 · 1 个子代理");
  assert.doesNotMatch(`${trace.label} ${trace.details}`, /正在执行|项进行中/u);
});

test("工具结果投影保留 fastsh/原生终端执行轨迹与实测耗时", async () => {
  const { projectEventsToChatEntries } = await import("../src/utils/harness.ts");
  const execution = {
    backend: "fastsh", durationMs: 57, commandCount: 3, fallbackReason: "明确未开始",
    failedCount: 1, skippedCount: 0
  };
  const [entry] = projectEventsToChatEntries([
    ["turn_started", {}],
    ["tool_call", { callId: "batch", toolName: "run_batch" }],
    ["tool_result", { callId: "batch", toolName: "run_batch", ok: true, durationMs: 80, execution }],
    ["turn_completed", {}]
  ].map(([type, payload], seq) => ({
    type, id: String(seq), seq, role: "system", payload: { turnId: "turn", ...payload },
    createdAt: "2026-12-24T00:00:00Z"
  })), []);
  assert.deepEqual(entry.toolCalls[0].execution, execution);
  assert.equal(entry.toolCalls[0].durationMs, 80);
});

test("终态收敛保留成功步骤，并同时覆盖普通错误与未返回结果的子代理", () => {
  const entry = {
    role: "assistant",
    toolCalls: [
      { callId: "done", status: "done" },
      { callId: "missing", status: "running" }
    ],
    subagents: [{ subagentId: "agent", status: "running" }, { subagentId: "ok", status: "done" }]
  };
  const settled = settleEndedTurnTraces(entry);
  assert.deepEqual(settled.toolCalls.map((step) => step.status), ["done", "interrupted"]);
  assert.deepEqual(settled.subagents.map((step) => step.status), ["interrupted", "done"]);
  assert.notEqual(settled, entry);
  assert.equal(settleEndedTurnTraces(settled), settled);
});

test("正文始终完整保留在回答区，不再按 answerStart 或结束语折叠为执行进度", async () => {
  const { splitAssistantOutput } = await import("../src/utils/chatUi.ts");
  const { projectEventsToChatEntries } = await import("../src/utils/harness.ts");
  const progress = "先检查。\n\n开始修改。\n\n正在验证。";
  const answer = "已完成修改。\n\n- 文件 A\n- 文件 B";
  const content = progress + "\n\n" + answer;
  const entry = { content, finishReason: "stop", toolCalls: [{}, {}, {}] };
  assert.deepEqual(splitAssistantOutput(entry), { progress: "", answer: content });
  assert.equal(splitAssistantOutput({ ...entry, finishReason: "aborted" }).answer, content);
  assert.deepEqual(splitAssistantOutput({ ...entry, content: "~~~text\n" + content, answerStart: 12 }),
    { progress: "", answer: "~~~text\n" + content });
  assert.deepEqual(splitAssistantOutput({ ...entry, content: progress }), { progress: "", answer: progress });
  const [restored] = projectEventsToChatEntries(["turn_started", "assistant_message", "turn_completed"].map((type, seq) =>
    ({ type, seq, payload: { turnId: "turn", content, ...(seq === 2 && { answerStart: progress.length }) } })));
  assert.deepEqual(splitAssistantOutput(restored), { progress: "", answer: content });
});

test("外部导入消息保留来源且不会合并成正在流式回复的助手轮次", async () => {
  const { projectEventsToChatEntries } = await import("../src/utils/harness.ts");
  const source = {
    harnessId: "codex",
    profileKey: "a".repeat(32),
    externalId: "thread-1",
    sourceItemId: "item-1"
  };
  const events = [
    { id: "u1", seq: 1, role: "user", type: "user_message", payload: { content: "旧问题", imported: true, importSource: source }, createdAt: "2026-12-16T08:00:00Z" },
    { id: "a1", seq: 2, role: "assistant", type: "assistant_message", payload: { content: "旧回答一", imported: true, importSource: source }, createdAt: "2026-12-16T08:01:00Z" },
    { id: "a2", seq: 3, role: "assistant", type: "assistant_message", payload: { content: "旧回答二", imported: true, importSource: source }, createdAt: "2026-12-16T08:02:00Z" }
  ];
  const entries = projectEventsToChatEntries(events, []);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].imported, true);
  assert.deepEqual(entries[0].importSource, {
    harnessId: "codex",
    externalId: "thread-1"
  });
  assert.deepEqual(entries.slice(1).map((entry) => entry.content), ["旧回答一", "旧回答二"]);
  assert.equal(entries.slice(1).every((entry) => entry.harnessId === "codex"), true);
  assert.equal(entries.slice(1).some((entry) => entry.isStreaming), false);
  assert.equal(entries.slice(1).some((entry) => entry.turnId), false);
});

test("Claude Code 导入历史隐藏内部任务通知，但保留普通人话和标签讨论", async () => {
  const { projectEventsToChatEntries } = await import("../src/utils/harness.ts");
  const notification = `<task-notification>
<task-id>task-1</task-id>
<status>completed</status>
<summary>Background command completed</summary>
</task-notification>`;
  const source = {
    harnessId: "claude-code",
    profileKey: "b".repeat(32),
    externalId: "claude-session-1",
    sourceItemId: "notification-1"
  };
  const events = [
    { id: "u1", seq: 1, role: "user", type: "user_message", payload: { content: "修复这个问题", imported: true, importSource: source }, createdAt: "2026-12-16T08:00:00Z" },
    { id: "n1", seq: 2, role: "user", type: "user_message", payload: { content: notification, imported: true, importSource: source }, createdAt: "2026-12-16T08:01:00Z" },
    { id: "n2", seq: 3, role: "assistant", type: "assistant_message", payload: { content: notification, imported: true, importSource: source }, createdAt: "2026-12-16T08:02:00Z" },
    { id: "a1", seq: 4, role: "assistant", type: "assistant_message", payload: { content: "已经修复并完成验证", imported: true, importSource: source }, createdAt: "2026-12-16T08:03:00Z" },
    { id: "u2", seq: 5, role: "user", type: "user_message", payload: { content: "请解释 <task-notification> 标签", imported: true, importSource: source }, createdAt: "2026-12-16T08:04:00Z" }
  ];
  const entries = projectEventsToChatEntries(events, []);
  assert.deepEqual(entries.map((entry) => entry.content), [
    "修复这个问题",
    "已经修复并完成验证",
    "请解释 <task-notification> 标签"
  ]);
});

test("用户消息记录显式选择的 Skill，重试来源复用同一技能", () => {
  const events = [
    {
      id: "u1", seq: 1, role: "user", type: "user_message",
      payload: { turnId: "turn-1", content: "精修设置页", attachedFiles: [], attachments: [], skillIds: ["ui-skill"] },
      createdAt: "2026-12-23T01:00:00Z"
    },
    {
      id: "a1", seq: 2, role: "assistant", type: "assistant_message",
      payload: { turnId: "turn-1", content: "已完成" }, createdAt: "2026-12-23T01:00:01Z"
    }
  ];
  const entries = projectEventsToChatEntries(events, []);
  assert.deepEqual(entries[0].skillIds, ["ui-skill"]);
  const retry = buildRetrySourceMap(entries);
  const assistant = entries.find((entry) => entry.role === "assistant");
  assert.ok(assistant);
  assert.deepEqual(retry.get(assistant.id)?.skillIds, ["ui-skill"]);
});

test("历史投影把未加载 Skill 事件呈现为轮次内系统提示，实时 SSE 缺失时仍可见", () => {
  const events = [
    {
      id: "u1", seq: 1, role: "user", type: "user_message",
      payload: { turnId: "turn-1", content: "精修设置页", attachedFiles: [], attachments: [], skillIds: ["ui-craft"] },
      createdAt: "2026-12-23T01:00:00Z"
    },
    {
      id: "e1", seq: 2, role: "system", type: "turn_started",
      payload: { sessionId: "s1", turnId: "turn-1", scene: "coding", modelId: "m", harnessId: "creaone-native" },
      createdAt: "2026-12-23T01:00:00Z"
    },
    {
      id: "e2", seq: 3, role: "system", type: "skill_unavailable",
      payload: {
        sessionId: "s1", turnId: "turn-1",
        skills: [{ id: "ui-craft", name: "UI 设计与精修", reason: "disabled" }]
      },
      createdAt: "2026-12-23T01:00:00Z"
    },
    {
      id: "a1", seq: 4, role: "assistant", type: "assistant_message",
      payload: { turnId: "turn-1", content: "验收完成" }, createdAt: "2026-12-23T01:00:01Z"
    }
  ];
  const entries = projectEventsToChatEntries(events, []);
  const notice = entries.find((entry) => entry.type === "skill_unavailable");
  assert.ok(notice);
  assert.equal(notice.role, "system");
  assert.equal(notice.turnId, "turn-1");
  assert.equal(notice.content, "技能未加载：UI 设计与精修（已在设置中禁用）");
  const assistantIndex = entries.findIndex((entry) => entry.role === "assistant");
  const noticeIndex = entries.indexOf(notice);
  assert.ok(noticeIndex >= 0 && noticeIndex < assistantIndex);

  // 非法/缺失原因不产生空提示，避免污染历史。
  const invalid = projectEventsToChatEntries([
    {
      id: "e3", seq: 1, role: "system", type: "skill_unavailable",
      payload: { sessionId: "s1", turnId: "turn-1", skills: [{ id: "x", reason: "bogus" }] },
      createdAt: "2026-12-23T01:00:00Z"
    }
  ], []);
  assert.equal(invalid.length, 0);
});
