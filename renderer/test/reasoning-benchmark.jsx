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
  const content = reasoning.querySelector(".reasoning-content");
  const layoutHeight = document.querySelector(".chat-scroll").scrollHeight;
  const expandMs = performance.now() - started;

  const initialChunks = [...content.querySelectorAll(".reasoning-chunk")];
  const initialChars = content.textContent.length;
  const firstChunk = initialChunks[0];
  const firstText = firstChunk.textContent;
  const meta = reasoning.querySelector(".reasoning-window-meta")?.textContent ?? "";

  const delta = "\n实时追加的尾部思考";
  const appendedAt = performance.now();
  flushSync(() => feed.append(new Map([["turn-live", { reasoning: delta }]])));
  const appendMs = performance.now() - appendedAt;
  current += delta;
  await frame();
  const appendedChunks = [...content.querySelectorAll(".reasoning-chunk")];
  const lastChunk = appendedChunks.at(-1);

  const earlier = [...reasoning.querySelectorAll("button")].find(button => button.textContent.includes("显示更早的"));
  check(earlier, "超长思考没有提供按需补载入口");
  const beforeEarlier = content.textContent.length;
  earlier.click();
  await frame();
  const earlierChars = content.textContent.length;
  const rendered = content.textContent;

  return {
    chars: current.length,
    domChars: initialChars,
    chunkCount: initialChunks.length,
    maxWindowChars: REASONING_TAIL_CHARS + REASONING_CHUNK_CHARS,
    expandMs: Math.round(expandMs * 10) / 10,
    appendMs: Math.round(appendMs * 10) / 10,
    layoutHeight,
    prefixHidden: !content.textContent.includes("最早思考记录"),
    metaHasTotal: meta.includes(String(current.length - delta.length)),
    stableChunk: appendedChunks[0] === firstChunk && firstChunk.textContent === firstText,
    tailAppended: lastChunk.textContent.includes(delta) && rendered.endsWith(delta),
    recordPreserved: rendered === current.slice(current.length - rendered.length),
    earlierAdded: earlierChars - beforeEarlier,
    earlierIsChunk: earlierChars - beforeEarlier === REASONING_CHUNK_CHARS ||
      earlierChars - beforeEarlier === REASONING_CHUNK_CHARS - 1
  };
};
