import test from "node:test";
import assert from "node:assert/strict";
import { readHistoryPrompt } from "../src/utils/historyPrompt.ts";
import { groupReadActivity } from "../src/utils/turnActivity.ts";

const row = { id: "s:t", sessionId: "s", turnId: "t", promptExcerpt: "截断的摘要" };
const prompt = "需求".repeat(3000) + "\n保留最后一行";

test("历史复用按会话和轮次读取完整需求，缺少原文不回填摘要", async () => {
  const signal = new AbortController().signal;
  const event = { type: "user_message", sessionId: "s", payload: { turnId: "t", content: prompt } };
  const other = { ...event, sessionId: "other" };
  assert.equal(await readHistoryPrompt({ sourceTurn: async () => [event, other] }, row, signal), prompt);
  await assert.rejects(readHistoryPrompt({ sourceTurn: async () => [other] }, row, signal), /没有可复用/);
});

test("流水线和自由编排按运行标识精确复用，忽略切页后迟到的结果", async () => {
  const controller = new AbortController();
  const run = { ...row, id: "r", prompt };
  const client = {
    listSessionWorkflows: async () => [{ ...run, id: "other", prompt: "错误" }, run],
    listDagRuns: async () => [{ ...run, turnId: "other", prompt: "错误" }, run],
  };
  for (const workflowId of ["r", undefined]) {
    assert.equal(await readHistoryPrompt(client, { ...run, workflowId }, controller.signal), prompt);
  }
  const pending = readHistoryPrompt(client, run, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("连续成功读取可分组，写入、审批、交错结果、失败与中断保持独立和原有顺序", () => {
  const read = (index, patch = {}) => ({ kind: "step", part: "both", index,
    step: { toolName: "read_file", status: "done", ok: true, ...patch } });
  const rows = [read(0), read(1), read(2), read(3, { toolName: "write_file" }),
    read(4, { status: "error" }), read(5, { status: "interrupted" }), read(6, { ok: false }),
    { kind: "approval" }, { ...read(7), part: "call" }, { ...read(7), part: "result" },
    read(8, { mcp: {} }), read(9), read(10)];
  const groups = groupReadActivity(rows);
  assert.deepEqual(groups.map(group => group.rows.length), [3,1,1,1,1,1,1,1,1,2]);
  assert.deepEqual(groups.flatMap(group => group.rows), rows);
});
