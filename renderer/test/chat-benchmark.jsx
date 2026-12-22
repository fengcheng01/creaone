import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AssistantMessageCard } from "../src/components/chat/ChatMessageCards";
import { TaskContext } from "../src/components/chat/AgentTasks";
import { createTaskProgress } from "../src/stores/taskProgress";
import { createChatFeed } from "../src/stores/chatFeed";
import "../src/styles/tokens.css";
import "../src/styles/app.css";

const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const root = createRoot(document.getElementById("root"));
const block = [
  "## 变更与验证", "", "**执行结果** 已读取本地文件并验证边界条件。[查看说明](https://example.org)", "",
  "```ts", ...Array.from({ length: 14 }, (_, i) => "const value" + i + " = " + i + ";"), "```", "",
  "| 名称 | 结果 |", "| --- | --- |", "| 预览 | 通过 |", "| 导出 | 通过 |", "", ""
].join("\n");
const content = block.repeat(Math.round(47000 / block.length));
const createdAt = new Date().toISOString();
const tasks = Array.from({ length: 6 }, (_, i) => ({
  id: "worker-" + i, role: "Worker " + i, status: "running", workerHarness: "creaone-native",
  taskPrompt: "检查本地文件", files: [], createdAt, startedAt: createdAt
}));
const tools = Array.from({ length: 300 }, (_, i) => ({
  callId: "step-" + i, toolName: "read_file", riskLevel: "L1", args: { path: "file-" + i },
  status: i === 200 ? "error" : "done", summary: "检查完成", output: "结果 " + i, durationMs: i
}));
const entry = { role: "assistant", id: "a", turnId: "t", toolCalls: tools, approvals: [], content: "", createdAt, isStreaming: true };
const progress = createTaskProgress();
const context = { progress, stages: new Map(), waiting: new Map([["worker-3", createdAt]]) };
const feed = createChatFeed(() => {});
const props = { tasks, harnesses: [], scenes: [], streamingBusy: true };
function render(message) {
  flushSync(() => root.render(<TaskContext.Provider value={context}>
    <AssistantMessageCard key={message.id} {...props} entry={message} feed={message.isStreaming ? feed : undefined} />
  </TaskContext.Provider>));
}
function update(delta, batch) {
  flushSync(() => {
    feed.append(new Map([["t", { text: delta }]]));
    for (const task of tasks) progress.push({ taskId: task.id, message: "检查第 " + batch + " 组文件", status: "running" });
  });
}

window.measureChat = async () => {
  if (getComputedStyle(document.getElementById("root")).display !== "flex") throw Error("未加载工作台样式");
  const start = performance.now();
  feed.update([entry]);
  render(entry);
  await frame();
  await frame();
  const openMs = Math.round(performance.now() - start);
  document.querySelector(".trace-summary").click();
  await frame();
  const mounted = document.querySelectorAll(".trace-step").length;
  const intervals = [];
  let last = await frame();
  let active = true;
  function tick(now) {
    intervals.push(now - last);
    last = now;
    if (active) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
  let next = performance.now();
  let folded = false;
  for (let batch = 0; batch < 100; batch++) {
    const size = Math.ceil(content.length / 100);
    update(content.slice(batch * size, (batch + 1) * size), batch);
    if (!folded) {
      const toggle = document.querySelector(".md-code-head [aria-expanded=true]");
      if (toggle) { toggle.click(); folded = true; }
    }
    next += 50;
    await new Promise(resolve => setTimeout(resolve, Math.max(0, next - performance.now())));
  }
  const final = { ...entry, content, isStreaming: false, finishReason: "stop", endedAt: new Date().toISOString() };
  feed.update([final]);
  render(final);
  await frame();
  await frame();
  active = false;
  intervals.sort((a, b) => a - b);
  const period = intervals[Math.floor(intervals.length / 2)];
  return {
    chars: content.length, openMs, mounted, totalMs: Math.round(performance.now() - start),
    samples: intervals.length, p95FrameMs: +intervals[Math.floor(intervals.length * 0.95)].toFixed(1),
    maxFrameMs: +intervals.at(-1).toFixed(1),
    missedFramesEstimate: intervals.reduce((n, ms) => n + Math.max(0, Math.round(ms / period) - 1), 0),
    folded: document.querySelector(".md-code-pre")?.hidden,
    tables: document.querySelectorAll(".md-table").length, expectedTables: content.length / block.length,
    collapsed: document.querySelector(".trace-summary").getAttribute("aria-expanded") === "false"
  };
};

window.verifyChat = async () => {
  const check = (ok, name) => { if (!ok) throw Error(name); };
  check(document.querySelector(".activity-failure")?.textContent.includes("1 项失败"), "收起后丢失失败提示");
  check(document.querySelectorAll(".agent-task-toggle").length === 6, "并行任务未完整展示");
  check(document.querySelectorAll(".agent-task-status.tone-queued").length === 1, "审批申请者未正确匹配");
  document.querySelector(".agent-task-toggle").click();
  await frame();
  check(document.querySelector(".task-body pre")?.textContent.includes("检查第 99 组文件"), "展开任务未显示输出");
  document.querySelector(".trace-summary").click();
  await frame();
  document.querySelector(".trace-heading button").click();
  await frame();
  check(document.querySelectorAll(".trace-step").length === 1 &&
    document.querySelector(".trace-number").textContent === "第 201 步", "筛选未保留原始步骤号");
};

// 在计时之后验证真实滚动容器。先制造足够的溢出，避免空日志碰巧通过。
window.verifyLiveActivity = async () => {
  const check = (ok, name) => { if (!ok) throw Error(name); };
  const gap = el => el.scrollHeight - el.clientHeight - el.scrollTop;
  const scroll = async (el, top) => {
    el.scrollTop = top;
    await frame();
    await frame();
  };
  const show = message => {
    feed.update([message]);
    render(message);
  };
  const point = (callId, reasoning) => ({ callId, reasoning, text: 0, result: true });
  const live = { ...entry, id: "long", toolCalls: tools.slice(0, 50), reasoning: "第 50 步之后的新思考",
    activity: tools.slice(0, 50).map(tool => point(tool.callId, 0)) };
  show(live);
  const toggle = document.querySelector(".trace-summary");
  check(toggle.textContent.includes(live.reasoning), "收起时看不到最新思考");
  toggle.click();
  await frame();
  const panel = document.querySelector(".trace-body");
  check(panel.scrollHeight > panel.clientHeight && gap(panel) <= 1 &&
    panel.querySelector(".reasoning-text")?.textContent.includes(live.reasoning), "展开时没有定位到最新思考");
  check(panel.querySelectorAll(".trace-step").length === 39 && panel.querySelector(".trace-number").textContent === "第 12 步",
    "运行中应只渲染最近 40 条活动");
  const appendReasoning = text => flushSync(() => feed.append(new Map([["t", { reasoning: text }]])));
  appendReasoning("\n更多思考".repeat(12));
  check(gap(panel) <= 1, "追加思考时未跟随");
  await scroll(panel, 0);
  const previous = panel.querySelector(".trace-step-wrap");
  const relativeTop = () => previous.getBoundingClientRect().top - panel.getBoundingClientRect().top;
  const top = relativeTop();
  const current = feed.current[0];
  show({ ...current, toolCalls: tools.slice(0, 51),
    activity: [...live.activity, point(tools[50].callId, current.reasoning.length)] });
  await frame();
  check(previous.isConnected && Math.abs(relativeTop() - top) <= 1, "新增工具结果挤掉了正在阅读的记录");
  panel.querySelector(".trace-earlier").click();
  await frame();
  check(panel.querySelector(".trace-number").textContent === "第 1 步" &&
    previous.isConnected && Math.abs(relativeTop() - top) <= 1, "加载更早活动后阅读位置偏移");
  const before = panel.scrollTop;
  appendReasoning("\n继续检查".repeat(18));
  check(Math.abs(panel.scrollTop - before) <= 1, "查看早期步骤时被拉回底部");
  await scroll(panel, panel.scrollHeight);
  appendReasoning("\n最新一行");
  check(gap(panel) <= 1, "重新贴底后没有恢复跟随");
  check(panel.querySelector(".reasoning-text:last-child")?.textContent.includes("最新一行"), "最新一条活动未回到视口");
  show({ ...feed.current[0], isStreaming: false, finishReason: "stop" });
  check(toggle.getAttribute("aria-expanded") === "false", "完成后未收起活动");

  const history = { ...live, isStreaming: false, finishReason: "stop" };
  show({ ...history, activity: live.activity.map(p => ({ ...p, inferred: true })) });
  toggle.click();
  await frame();
  check(document.querySelector(".trace-grouped")?.textContent.includes(live.reasoning) &&
    document.querySelectorAll(".reasoning-text").length === 1, "历史记录缺少位置时应单独汇总思考");
  show(history);
  check(!document.querySelector(".trace-grouped") && document.querySelector(".trace-number").textContent === "第 1 步",
    "有位置的已完成活动应保留顺序并从第一步展示");
};

window.verifyWorkerLog = async () => {
  const log = document.querySelector(".task-body pre");
  const gap = () => log.scrollHeight - log.clientHeight - log.scrollTop;
  if (log.scrollHeight <= log.clientHeight || gap() > 1) throw Error("日志打开时未贴底");
  const append = line => flushSync(() => progress.push({
    taskId: tasks[0].id, status: "running", message: line.repeat(10)
  }));
  append("第一批输出\n");
  if (gap() > 1) throw Error("追加输出后日志落后 " + gap() + "px");
  log.scrollTop = 100;
  await frame();
  const before = log.scrollTop;
  append("第二批输出\n");
  if (Math.abs(log.scrollTop - before) > 1) throw Error("阅读旧日志时发生跳动");
  log.scrollTop = log.scrollHeight;
  append("第三批输出\n");
  if (gap() > 1) throw Error("日志回到底部后没有恢复跟随");
};
