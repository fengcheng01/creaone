import test from "node:test";
import assert from "node:assert/strict";
import { streamMarkdown } from "../src/utils/streamMarkdown.ts";
import { activityPoint, activityRows, latestActivity } from "../src/utils/turnActivity.ts";
import { projectEventsToChatEntries } from "../src/utils/harness.ts";
import { createChatFeed } from "../src/stores/chatFeed.ts";
import { createTaskProgress } from "../src/stores/taskProgress.ts";

test("增量复用前缀，空行不切断围栏、嵌套列表，替换时丢弃旧缓存", () => {
  const start = "首段\n\n```ts\nfirst\n\nsecond\n";
  const first = streamMarkdown(start);
  assert.equal(first.blocks.length, 1);
  const next = streamMarkdown(start + "``", first);
  assert.equal(next.blocks[0], first.blocks[0]);
  assert.equal(next.tail.text, "```ts\nfirst\n\nsecond\n");
  const more = streamMarkdown(next.source + "`\n\n- A\n\n  - B\n\n- C", next);
  assert.equal(more.blocks.length, 2);
  assert.ok(more.tail.text.startsWith("- A"));
  assert.equal(streamMarkdown("另外一段", more).blocks.length, 0);
});

test("预览未完成链接和表格，终态恢复原文，跨块引用保留整篇上下文", () => {
  assert.equal(streamMarkdown("详见[文件](https://ex").tail.text, "详见文件");
  assert.equal(streamMarkdown("| 名称 | 结果 |\n| --- | -").tail.text, "| 名称 | 结果 |\n");
  for (const source of ["段落\n\n    缩进代码\n\n# 标题\n\n[链接](未完成", "A\r\n\r\nB\r\n", "~~~\n\n~~"]) {
    const final = streamMarkdown(source, undefined, true);
    assert.equal([...final.blocks, final.tail].map(row => row.text).join(""), source);
  }
  const doc = "[链接][x]\n\n[x]: https://example.com";
  assert.equal(streamMarkdown(doc, undefined, true).tail.text, doc);
});

test("回放合并输出时按工具位置切分思考和进度，并行结果按到达顺序显示", () => {
  const records = [
    ["turn_started", {}],
    ["tool_call", { callId: "a", textOffset: 0, reasoningOffset: 1 }],
    ["tool_call", { callId: "b", textOffset: 2, reasoningOffset: 1 }],
    ["tool_result", { callId: "b", ok: true, textOffset: 2, reasoningOffset: 1 }],
    ["tool_result", { callId: "a", ok: false, textOffset: 2, reasoningOffset: 2 }],
    ["reasoning_delta", { delta: "甲乙" }],
    ["assistant_message", { content: "进度答案" }],
    ["turn_completed", { answerStart: 2 }]
  ];
  const [entry] = projectEventsToChatEntries(records.map(([type, payload], seq) => ({
    id: "e" + seq, seq, type, createdAt: new Date(seq * 1000).toISOString(), payload: { ...payload, turnId: "t" }
  })));
  const rows = activityRows(entry.toolCalls, entry.activity, entry.reasoning, "进度", [], false);
  assert.deepEqual(rows.map(row => row.text ?? row.step.callId + row.part), ["甲", "acall", "进度", "bboth", "乙", "aresult"]);
  const errors = activityRows(entry.toolCalls, entry.activity, entry.reasoning, "进度", [], true);
  assert.deepEqual(errors.map(row => row.step.callId), ["a"]);
  assert.equal(Date.parse(entry.endedAt) - Date.parse(entry.createdAt), 7000);
});

test("正文增量不发布整页，结算和重连读到所有内容，缺失起始事件也能挂载", () => {
  const snapshots = [];
  const feed = createChatFeed(entries => snapshots.push(entries));
  let n = 0;
  const unsubscribe = feed.subscribe(() => n++);
  feed.append(new Map([["t", { text: "第一" }]]));
  feed.append(new Map([["t", { text: "段", reasoning: "检查" }]]));
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0][0].content, "第一");
  assert.equal(n, 2);
  unsubscribe();
  feed.update(entries => entries.map(entry => ({ ...entry, isStreaming: false })));
  assert.equal(snapshots[1][0].content, "第一段");
  assert.equal(snapshots[1][0].reasoning, "检查");
});

test("任务快照按 ID 通知，去重且有上限，切换会话后释放", () => {
  const progress = createTaskProgress();
  let calls = 0;
  const unsubscribe = progress.subscribe("a", () => calls++);
  for (let i = 0; i < 150; i++) progress.push({ taskId: "b", message: String(i), toolName: "read_file" });
  assert.equal(progress.read("b").log.length, 80);
  for (const message of ["检查", "检查", "检查完成"]) progress.push({ taskId: "a", message });
  assert.equal(calls, 2);
  assert.deepEqual(progress.read("a").log, ["检查完成"]);
  unsubscribe();
  progress.clear();
  assert.equal(progress.read("a"), undefined);
});

test("最新思考优先于已结束的工具，旧思考不会冒充正在执行的步骤", () => {
  const steps = [{ callId: "one", summary: "读取文件完成" }, { callId: "two", summary: "检查完成" }];
  const points = [activityPoint({ content: "", reasoning: "旧思考" }, "one", true, {}, "live")];
  assert.equal(latestActivity(steps, points, "旧思考"), "读取文件完成");
  assert.equal(latestActivity(steps, points, "旧思考继续核对\n最新进展"), "最新进展");
  const rows = activityRows(steps, undefined, "最新思考", "", [], false);
  assert.equal(rows.at(-1).text, "最新思考");
});

test("历史回放区分无位置数据和明确记录的零偏移", () => {
  const project = offsets => projectEventsToChatEntries([
    { seq: 1, id: "a", type: "tool_call", payload: { callId: "one", turnId: "turn", ...offsets } },
    { seq: 2, id: "b", type: "reasoning_delta", payload: { delta: "合并思考", turnId: "turn" } }
  ])[0].activity[0];
  assert.equal(project({}).inferred, true);
  assert.equal(project({ textOffset: -1, reasoningOffset: "0" }).inferred, true);
  assert.ok(!project({ textOffset: 0, reasoningOffset: 0 }).inferred);
  assert.ok(!activityPoint({ content: "" }, "one", false, {}, "live").inferred);
});
