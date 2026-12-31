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
    activityExpanded: document.querySelector(".trace-summary").getAttribute("aria-expanded") === "true"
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
  if (document.querySelector(".trace-summary").getAttribute("aria-expanded") !== "true") {
    document.querySelector(".trace-summary").click();
    await frame();
  }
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
  const live = { ...entry, id: "long", content: "已显示的正文第一段。\n\n", toolCalls: tools.slice(0, 50), reasoning: "第 50 步之后的新思考",
    activity: tools.slice(0, 50).map(tool => point(tool.callId, 0)) };
  show(live);
  check(document.querySelector(".answer-prose")?.textContent.includes("已显示的正文第一段"),
    "流式正文未完整保留在回答区");
  flushSync(() => feed.append(new Map([["t", { text: "追加的新内容。" }]])));
  await frame();
  const streamedProse = document.querySelector(".answer-prose");
  check(streamedProse?.textContent.includes("已显示的正文第一段") &&
    streamedProse.textContent.includes("追加的新内容。") && !document.querySelector(".progress-prose"),
    "流式新增正文未按原位置追加或被折叠进活动区");
  const toggle = document.querySelector(".trace-summary");
  check(toggle.textContent.includes(live.reasoning), "收起时看不到最新思考");
  check(toggle.classList.contains("is-status-bar"), "运行中的折叠摘要没有使用固定状态栏");
  const preview = toggle.querySelector(".activity-preview");
  const previewStyle = getComputedStyle(preview);
  check(previewStyle.whiteSpace === "nowrap" && previewStyle.textOverflow === "ellipsis" &&
    previewStyle.overflow === "hidden", "折叠预览没有固定单行并省略超长内容");
  const wideHeight = toggle.getBoundingClientRect().height;
  const widePreviewHeight = preview.getBoundingClientRect().height;
  for (let i = 0; i < 8; i++) {
    flushSync(() => feed.append(new Map([["t", { reasoning: "\n合并刷新第 " + i + " 段" }]])));
  }
  await new Promise(resolve => setTimeout(resolve, 180));
  await frame();
  check(preview.textContent.includes("合并刷新第 7 段"), "折叠预览没有显示合并后的最新思考");
  check(Math.abs(toggle.getBoundingClientRect().height - wideHeight) <= 0.5 &&
    Math.abs(preview.getBoundingClientRect().height - widePreviewHeight) <= 0.5,
    "宽屏流式更新改变了状态栏高度");

  const statusHost = toggle.parentElement;
  statusHost.style.width = "360px";
  await frame();
  await frame();
  const narrowHeight = toggle.getBoundingClientRect().height;
  const narrowPreviewHeight = preview.getBoundingClientRect().height;
  check(narrowHeight > wideHeight, "窄屏状态栏没有预留第二行");
  for (let i = 0; i < 8; i++) {
    flushSync(() => feed.append(new Map([["t", { reasoning: "\n窄屏合并第 " + i + " 段" }]])));
  }
  await new Promise(resolve => setTimeout(resolve, 180));
  await frame();
  check(preview.textContent.includes("窄屏合并第 7 段"), "窄屏折叠预览没有更新到最新思考");
  check(Math.abs(toggle.getBoundingClientRect().height - narrowHeight) <= 0.5 &&
    Math.abs(preview.getBoundingClientRect().height - narrowPreviewHeight) <= 0.5,
    "窄屏流式更新改变了状态栏行数：" + narrowHeight + " → " + toggle.getBoundingClientRect().height +
      "，预览 " + narrowPreviewHeight + " → " + preview.getBoundingClientRect().height);
  toggle.click();
  await frame();
  check(preview.textContent === "" &&
    Math.abs(toggle.getBoundingClientRect().height - narrowHeight) <= 0.5,
    "展开后清空预览时没有保留原有高度");
  statusHost.style.width = "";
  await frame();
  const panel = document.querySelector(".trace-body");
  check(panel.scrollHeight > panel.clientHeight && gap(panel) <= 1 &&
    panel.querySelector(".reasoning-text")?.textContent.includes(live.reasoning), "展开时没有定位到最新思考");
  check(panel.querySelectorAll(".trace-step").length === 39 && panel.querySelector(".trace-number").textContent === "第 12 步",
    "运行中应只渲染最近 40 条活动");
  const appendReasoning = text => flushSync(() => feed.append(new Map([["t", { reasoning: text }]])));
  appendReasoning("\n更多思考".repeat(12));
  check(gap(panel) <= 1, "追加思考时未跟随");
  // 同一帧内提交增量，故意不等 scroll 事件。
  panel.scrollTop = 0;
  appendReasoning("\n同帧增量".repeat(10));
  check(panel.scrollTop <= 1, "同帧上滚后被拉回 " + panel.scrollTop + "px");
  panel.scrollTop = panel.scrollHeight;
  appendReasoning("\n重新贴底");
  check(gap(panel) <= 1, "同帧贴底后没有跟随");
  panel.scrollTop = 0;
  const previous = panel.querySelector(".trace-step-wrap");
  const relativeTop = () => previous.getBoundingClientRect().top - panel.getBoundingClientRect().top;
  const top = relativeTop();
  const current = feed.current[0];
  show({ ...current, toolCalls: tools.slice(0, 51),
    activity: [...live.activity, point(tools[50].callId, current.reasoning.length)] });
  await frame();
  check(previous.isConnected && Math.abs(relativeTop() - top) <= 1, "新增工具结果挤掉了正在阅读的记录");
  check(document.querySelector(".answer-prose")?.textContent.includes("已显示的正文第一段") &&
    !document.querySelector(".progress-prose"), "新增工具调用折叠了已展示正文");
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
  const proseTop = document.querySelector(".answer-prose").getBoundingClientRect().top;
  const panelTop = panel.scrollTop;
  const summaryHeight = toggle.getBoundingClientRect().height;
  show({ ...feed.current[0], isStreaming: false, finishReason: "stop" });
  await frame();
  check(toggle.getAttribute("aria-expanded") === "true" && document.querySelector(".trace-body") === panel,
    "完成后活动面板被收起或重建");
  check(Math.abs(panel.scrollTop - panelTop) <= 1, "完成后活动面板滚动锚点跳动");
  check(Math.abs(document.querySelector(".answer-prose").getBoundingClientRect().top - proseTop) <= 1,
    "完成后已展示正文位置跳动");
  check(Math.abs(toggle.getBoundingClientRect().height - summaryHeight) <= 0.5, "完成后状态栏高度变化");
  check(document.querySelector(".answer-prose")?.textContent.includes("已显示的正文第一段") &&
    document.querySelector(".answer-prose").textContent.includes("追加的新内容。") && !document.querySelector(".progress-prose"),
    "完成后已展示正文被折叠或改写");

  const history = { ...live, isStreaming: false, finishReason: "stop" };
  show({ ...history, activity: live.activity.map(p => ({ ...p, inferred: true })) });
  await frame();
  check(document.querySelector(".trace-grouped")?.textContent.includes(live.reasoning) &&
    document.querySelectorAll(".reasoning-text").length === 1, "历史记录缺少位置时应单独汇总思考");
  show(history);
  check(!document.querySelector(".trace-grouped") && document.querySelector(".trace-number").textContent === "第 1 步",
    "有位置的已完成活动应保留顺序并从第一步展示");

  // 收起状态完成：正文位置、状态栏高度与收起状态在结束后保持不变。
  const collapsedLive = {
    ...entry, id: "collapsed", content: "收起状态的正文。\n\n", toolCalls: tools.slice(0, 3),
    reasoning: "收起状态思考", activity: tools.slice(0, 3).map(item => point(item.callId, 0)),
  };
  show(collapsedLive);
  const collapsedToggle = document.querySelector(".trace-summary");
  check(collapsedToggle.getAttribute("aria-expanded") === "false", "新轮活动不应默认展开");
  const collapsedProseTop = document.querySelector(".answer-prose").getBoundingClientRect().top;
  const collapsedHeight = collapsedToggle.getBoundingClientRect().height;
  show({ ...collapsedLive, isStreaming: false, finishReason: "stop" });
  await frame();
  check(document.querySelector(".trace-summary").getAttribute("aria-expanded") === "false",
    "收起状态完成后不应自动展开或改变活动状态");
  check(Math.abs(document.querySelector(".answer-prose").getBoundingClientRect().top - collapsedProseTop) <= 1,
    "收起状态完成后已展示正文位置跳动");
  check(Math.abs(document.querySelector(".trace-summary").getBoundingClientRect().height - collapsedHeight) <= 0.5,
    "收起状态完成后状态栏高度变化");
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
  const markerTop = (marker = "检查第 28 组文件") => {
    const nodes = document.createTreeWalker(log, NodeFilter.SHOW_TEXT);
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const start = node.data.indexOf(marker);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 1);
      return range.getBoundingClientRect().top - log.getBoundingClientRect().top;
    }
    throw Error("日志标记丢失");
  };
  const before = markerTop();
  if (before < 0 || before >= log.clientHeight) throw Error("日志标记不在视口内");
  append("第二批输出\n");
  if (Math.abs(markerTop() - before) > 1) throw Error("淘汰旧日志后阅读位置偏移 " + (markerTop() - before) + "px");
  for (let i = 0; i < 4; i++) append("连续输出 " + i + "\n");
  if (Math.abs(markerTop() - before) > 1) throw Error("连续淘汰旧日志后阅读位置偏移 " + (markerTop() - before) + "px");
  log.scrollTop = log.scrollHeight;
  append("第三批输出\n");
  if (gap() > 1) throw Error("日志回到底部后没有恢复跟随");

  // 两条多行记录同时离开窗口，新的增量快照只应替换末条。
  const push = message => progress.push({ taskId: tasks[0].id, status: "running", message });
  flushSync(() => {
    push("第一条\n续行");
    push("第二条\n续行\n续行");
    for (let i = 2; i < 80; i++) push("记录 " + i + " 行");
  });
  log.scrollTop = 180;
  const marker = "记录 10 行";
  const top = markerTop(marker);
  flushSync(() => { push("下一条"); push("末条"); push("末条增量"); });
  if (Math.abs(markerTop(marker) - top) > 1) throw Error("批量淘汰多行日志后阅读位置偏移");
  const scrollTop = log.scrollTop;
  flushSync(() => push("末条增量\n继续输出"));
  if (Math.abs(log.scrollTop - scrollTop) > 1) throw Error("仅更新末条日志时发生跳动");
  flushSync(() => {
    for (let i = 0; i < 80; i++) push("新日志 " + i + " 行");
  });
  if (log.scrollTop > 1) throw Error("旧日志全部淘汰后应从最早保留的日志开始阅读");
};
