import assert from "node:assert/strict";
import test from "node:test";
import {
  queueItemAttachmentCount,
  queueItemEditText,
  queueItemKindLabel,
  queueItemMeta,
  queueItemTitle,
  queueMessageInstruction,
  resolveOutgoingMessageMode,
} from "../src/utils/messageQueue.ts";

test("队列同时识别普通消息与编排任务，并展示模式、附件和暂停状态", () => {
  const workflow = {
    id: "workflow-1",
    kind: "workflow",
    workflow: {
      prompt: "实现登录页",
      mode: "frontend_only",
      attachments: [{ kind: "image", id: "a".repeat(24) }],
    },
  };
  const message = {
    id: "message-1",
    kind: "message",
    input: { content: "继续补充校验" },
  };
  assert.equal(queueItemTitle(workflow), "实现登录页");
  assert.equal(queueItemKindLabel(workflow), "编排");
  assert.equal(queueItemEditText(workflow), "实现登录页");
  assert.match(queueItemMeta(workflow, null), /编排队列.*仅前端.*1 个附件.*等待空闲自动启动/u);
  assert.match(queueItemMeta(workflow, "编排执行失败"), /等待手动继续/u);
  assert.equal(queueItemTitle(message), "继续补充校验");
  assert.equal(queueItemKindLabel(message), "消息");
  assert.equal(queueItemEditText(message), "继续补充校验");
  assert.equal(queueItemMeta(message, null), "");
  assert.equal(queueItemKindLabel({ ...message, targetTurnId: "turn-1" }), "本轮补充");
});

test("自由流程队列项展示冻结标题、正文、附件与状态，不按普通消息读取 input", () => {
  const dag = {
    id: "dag-queue-1",
    kind: "dag",
    runId: "run-1",
    title: "产品研发团队",
    prompt: "实现支付超时处理",
    attachmentCount: 2,
  };
  assert.equal(queueItemTitle(dag), "产品研发团队");
  assert.equal(queueItemKindLabel(dag), "自由流程");
  assert.equal(queueItemEditText(dag), "实现支付超时处理");
  assert.match(queueItemMeta(dag, null), /自由流程队列.*2 个附件.*等待空闲自动启动/u);
  assert.match(queueItemMeta(dag, "当前轮次仍在收尾"), /等待手动继续/u);

  const legacyDag = { id: "dag-queue-old", kind: "dag", runId: "run-old" };
  assert.equal(queueItemTitle(legacyDag), "自由流程");
  assert.equal(queueItemEditText(legacyDag), "");
  assert.equal(queueItemAttachmentCount(legacyDag), 0);
  assert.equal(queueItemMeta(legacyDag, null), "自由流程队列 · 等待空闲自动启动");
});

test("本轮引导只匹配消息项，编排任务不会被误当成本轮补充", () => {
  const instruction = { id: "m2", kind: "message", input: { content: "只列名称" }, targetTurnId: "turn-1" };
  assert.equal(queueMessageInstruction([
    { id: "w1", kind: "workflow", workflow: { prompt: "审测" } },
    instruction,
  ]), instruction);
});

test("暂停队列不会再劫持空闲会话的新消息，并明确提供仅发送当前消息的模式", () => {
  assert.equal(resolveOutgoingMessageMode({
    isStreaming: false,
    hasActiveWorkflow: false,
    queueItems: 2,
    queuePaused: true,
  }), "direct-preserve-queue");
  assert.equal(resolveOutgoingMessageMode({
    isStreaming: false,
    hasActiveWorkflow: false,
    queueItems: 2,
    queuePaused: false,
  }), "queued");
  assert.equal(resolveOutgoingMessageMode({
    isStreaming: true,
    hasActiveWorkflow: false,
    queueItems: 2,
    queuePaused: true,
  }), "queued");
  assert.equal(resolveOutgoingMessageMode({
    isStreaming: false,
    hasActiveWorkflow: false,
    queueItems: 0,
    queuePaused: false,
  }), "direct");
});
