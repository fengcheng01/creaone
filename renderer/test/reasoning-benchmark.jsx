import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AssistantMessageCard } from "../src/components/chat/ChatMessageCards";
import { TaskContext } from "../src/components/chat/AgentTasks";
import { createTaskProgress } from "../src/stores/taskProgress";
import { createChatFeed } from "../src/stores/chatFeed";
import { REASONING_CHUNK_CHARS, REASONING_TAIL_CHARS } from "../src/utils/reasoningWindow";
import "../src/styles/tokens.css";
import "../src/styles/app.css";

const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
const noop = () => {};
const resolveNoop = async () => true;
const seed = "最早思考记录：分析构建日志、定位渲染瓶颈并保留完整历史。\n";
const fullReasoning = (seed + "分块窗口与流式追加必须稳定复用已有内容。\n".repeat(60_000))
  .slice(0, 1_201_128);
const createdAt = new Date().toISOString();
const feed = createChatFeed(noop);
const initialEntry = {
  role: "assistant", id: "reasoning-turn", turnId: "turn-live", toolCalls: [], approvals: [],
  content: "", reasoning: fullReasoning, createdAt, isStreaming: true
};
feed.update([initialEntry]);
const context = { progress: createTaskProgress(), stages: new Map(), waiting: new Map() };

function Harness() {
  const [screen, setScreen] = useState("tasks");
  const entry = useMemo(() => initialEntry, []);
  return screen === "tasks"
    ? <div className="task-dialog" role="dialog" aria-label="任务中心">
        <button id="task-jump" type="button" onClick={() => setScreen("session")}>跳转到运行中的会话</button>
      </div>
    : <TaskContext.Provider value={context}>
        <AssistantMessageCard sessionId="task-session" entry={entry} scenes={[]} harnesses={[]} tasks={[]}
          feed={feed} streamingBusy stopping={false} isLatest onContinueSteps={noop} onLinkError={noop}
          onQuoteReply={noop} onResolveApproval={resolveNoop} onCancelTask={resolveNoop} onViewDiff={noop} />
      </TaskContext.Provider>;
}

createRoot(document.getElementById("root")).render(<Harness />);

window.measureReasoningJump = async () => {
  const check = (ok, message) => { if (!ok) throw Error(message); };
  let current = fullReasoning;
  const jump = document.querySelector("#task-jump");
  check(jump, "任务中心入口未渲染");
  jump.click();
  await frame();
  const summary = document.querySelector(".trace-summary");
  check(summary, "跳转后未找到运行中会话的思考入口");
  const started = performance.now();
  summary.click();
  await frame();
  await frame();
  const reasoning = document.querySelector(".reasoning-text");
  check(reasoning, "立即展开思考后未渲染思考区域");
  const scroller = reasoning.closest(".trace-body") ?? reasoning;
  const content = reasoning.querySelector(".reasoning-content");
  const layoutHeight = document.querySelector(".chat-scroll").scrollHeight;
  const expandMs = performance.now() - started;

  const initialChunks = [...content.querySelectorAll(".reasoning-chunk")];
  const initialChars = content.textContent.length;
  const firstChunk = initialChunks[0];
  const firstText = firstChunk.textContent;
  const meta = reasoning.querySelector(".reasoning-window-meta")?.textContent ?? "";

  const liveDelta = "\n实时追加的尾部思考";
  const liveAppendAt = performance.now();
  flushSync(() => feed.append(new Map([["turn-live", { reasoning: liveDelta }]])));
  const liveAppendMs = performance.now() - liveAppendAt;
  current += liveDelta;
  await frame();
  const liveChunks = [...content.querySelectorAll(".reasoning-chunk")];
  const liveLastChunk = liveChunks.at(-1);
  const liveTailAppended = liveLastChunk.textContent.includes(liveDelta) &&
    content.textContent.endsWith(liveDelta);
  const stableChunk = liveChunks[0] === firstChunk && firstChunk.textContent === firstText;

  // 用户向上阅读后固定当前窗口；此时新到的流式内容只能累计未读，不能继续扩 DOM。
  scroller.scrollTop = 0;
  scroller.dispatchEvent(new Event("scroll"));
  await frame();
  const pinnedChunks = [...content.querySelectorAll(".reasoning-chunk")];
  const pinnedChars = content.textContent.length;
  const historyDelta = "\n后续未读思考：检查渲染窗口、滚动锚点与未读计数。\n".repeat(45_000);
  const pinnedAppendAt = performance.now();
  flushSync(() => feed.append(new Map([["turn-live", { reasoning: historyDelta }]])));
  const pinnedAppendMs = performance.now() - pinnedAppendAt;
  current += historyDelta;
  await frame();

  const pinnedAfterAppendChunks = [...content.querySelectorAll(".reasoning-chunk")];
  const pinnedAfterAppendText = content.textContent;
  const unread = reasoning.querySelector(".reasoning-unread")?.textContent ?? "";
  const backToLatest = [...reasoning.querySelectorAll("button")]
    .find(button => button.textContent.includes("回到最新"));
  check(backToLatest, "固定历史窗口后没有提供回到最新入口");

  const earlier = [...reasoning.querySelectorAll("button")]
    .find(button => button.textContent.includes("显示更早的"));
  check(earlier, "超长思考没有提供按需补载入口");
  const beforeEarlier = content.textContent.length;
  earlier.click();
  await frame();
  const earlierChars = content.textContent.length;
  const earlierStillPinned = !content.textContent.includes("后续未读思考：检查渲染窗口");

  backToLatest.click();
  await frame();
  await frame();
  const latestChunks = [...content.querySelectorAll(".reasoning-chunk")];
  const latestRendered = content.textContent;
  const latestAtBottom =
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 12;

  return {
    chars: current.length,
    domChars: initialChars,
    chunkCount: initialChunks.length,
    liveChunkCount: liveChunks.length,
    maxWindowChars: REASONING_TAIL_CHARS + REASONING_CHUNK_CHARS,
    expandMs: Math.round(expandMs * 10) / 10,
    liveAppendMs: Math.round(liveAppendMs * 10) / 10,
    pinnedAppendMs: Math.round(pinnedAppendMs * 10) / 10,
    layoutHeight,
    prefixHidden: !content.textContent.includes("最早思考记录"),
    metaHasTotal: meta.includes(String(fullReasoning.length)),
    stableChunk,
    liveTailAppended,
    pinnedChunkCount: pinnedChunks.length,
    pinnedAfterAppendChunkCount: pinnedAfterAppendChunks.length,
    pinnedChars,
    pinnedAfterAppendChars: pinnedAfterAppendText.length,
    historyKeptOut: !pinnedAfterAppendText.includes("后续未读思考：检查渲染窗口"),
    unreadCountShown: unread.includes(String(historyDelta.length)),
    recordPreserved: current.endsWith(historyDelta) &&
      current.startsWith(fullReasoning) &&
      current.length === fullReasoning.length + liveDelta.length + historyDelta.length,
    earlierAdded: earlierChars - beforeEarlier,
    earlierIsChunk: earlierChars - beforeEarlier === REASONING_CHUNK_CHARS ||
      earlierChars - beforeEarlier === REASONING_CHUNK_CHARS - 1,
    earlierStillPinned,
    latestChunkCount: latestChunks.length,
    latestChars: latestRendered.length,
    latestTailContains: latestRendered.endsWith(historyDelta.slice(-200)),
    latestAtBottom,
  };
};
