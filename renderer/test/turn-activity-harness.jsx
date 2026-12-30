import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { TurnActivity } from "../src/components/chat/TurnActivity";
import { HistoryState } from "../src/components/chat/HistoryState";
import { summarizeTrace } from "../src/utils/chatUi";

const LONG_CMD = "pwsh -NoProfile -Command " + "VeryLongUnbrokenSegmentWithoutSpaces_".repeat(8) + " --flag=true";
const LONG_REASONING = "分析执行轨迹：\n" + "这是较长的思考摘要文本，用于验证展开后不会横向撑宽整个对话消息容器。".repeat(16);

function makeStep(index, status = "done") {
  return {
    callId: `call-${index}`,
    toolName: "run_shell",
    args: { command: LONG_CMD, cwd: "C:\\Users\\demo\\very-long-workspace-path\\sub-directory" },
    status,
    ok: status !== "error",
    riskLevel: "L1",
    summary: `第 ${index} 步命令执行完成`,
    output: "stdout: " + "OUTPUT_TOKEN_".repeat(30),
    durationMs: 120 + index * 10,
  };
}

function Harness() {
  const [liveMode, setLiveMode] = useState(false);
  const [liveSteps, setLiveSteps] = useState([makeStep(1, "done"), makeStep(2, "running")]);
  const [historyMap] = useState(() => new Map());

  const doneCalls = [makeStep(1, "done"), makeStep(2, "done")];
  const doneTrace = summarizeTrace(doneCalls, [], false);
  const liveTrace = summarizeTrace(liveSteps, [], false);

  window.__turnActivityTest = {
    setLiveMode,
    appendLiveStep: () => setLiveSteps(prev => [...prev, makeStep(prev.length + 1, "done")]),
  };

  return (
    <HistoryState.Provider value={historyMap}>
      <div className="app-shell">
        <div className="workspace-layout left-collapsed right-collapsed" style={{ "--sidebar-width": "0px", "--panel-width": "0px" }}>
          <main className="main-stage">
            <div className="chat-scroll" id="chatScroll">
              {/* 1. 真实 TurnActivity 消息（含超长命令、超长思考与正文） */}
              <div className="msg-row" id="msgActivity">
                <div className="msg-assistant">
                  <TurnActivity
                    id={liveMode ? "turn-live" : "turn-done"}
                    harnessId="creaone-native"
                    trace={liveMode ? liveTrace : doneTrace}
                    progress=""
                    reasoning={LONG_REASONING}
                    points={[]}
                    approvals={{ pending: [], resolved: [], counts: { rejected: 0, timedOut: 0, cancelled: 0 } }}
                    start="2026-12-30T01:00:00Z"
                    end={liveMode ? undefined : "2026-12-30T01:00:05Z"}
                    live={liveMode}
                    failed={false}
                    stopping={false}
                    answering={false}
                    fileContext={{ workspaceId: "personal", sessionId: "s1", rootPath: null }}
                    onLinkError={() => {}}
                  />
                  <div className="msg-prose answer-prose" id="answerProse">
                    这是一段常规助手回复正文，用于在展开和收起执行时间线前后对比消息宽度与左右边界位置。
                  </div>
                </div>
              </div>

              {/* 2. 对照消息：包含长代码块 pre 与宽表格 table */}
              <div className="msg-row" id="msgWithPreTable">
                <div className="msg-assistant">
                  <div className="msg-prose answer-prose">
                    <div className="md-code-block">
                      <pre className="md-code-pre"><code>{"const veryLongLine = '" + "x".repeat(260) + "';"}</code></pre>
                    </div>
                    <div className="md-table-wrap">
                      <table className="md-table">
                        <thead>
                          <tr>
                            {Array.from({ length: 12 }, (_, i) => <th key={i}>超宽列名_{i + 1}</th>)}
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            {Array.from({ length: 12 }, (_, i) => <td key={i}>单元格内容_{i + 1}_用于验证横向局部滚动</td>)}
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="composer-wrap">
              <div className="telemetry-bar" id="telemetryBar">
                <span className="telemetry-speed">80 tok/s</span>
              </div>
            </div>
          </main>
        </div>
      </div>
    </HistoryState.Provider>
  );
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, label, timeoutMs = 4000) => {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error(`等待超时：${label}`);
    await sleep(20);
  }
};

function measure() {
  const msg = document.getElementById("msgActivity").getBoundingClientRect();
  const prose = document.getElementById("answerProse").getBoundingClientRect();
  const summary = document.querySelector("#msgActivity .trace-summary").getBoundingClientRect();
  const preMsg = document.getElementById("msgWithPreTable").getBoundingClientRect();
  const bar = document.getElementById("telemetryBar").getBoundingClientRect();
  const traceBody = document.querySelector("#msgActivity .trace-body");
  const traceRect = traceBody ? traceBody.getBoundingClientRect() : null;
  return {
    msgW: msg.width, msgL: msg.left, msgR: msg.right,
    proseW: prose.width, proseL: prose.left,
    summaryH: summary.height,
    preW: preMsg.width, preL: preMsg.left,
    barH: bar.height,
    traceRight: traceRect ? traceRect.right : null,
  };
}

function assertClose(a, b, label) {
  if (Math.abs(a - b) > 1) {
    throw new Error(`${label} 偏差超过 1 CSS px：${a.toFixed(2)} vs ${b.toFixed(2)}`);
  }
}

const root = createRoot(document.getElementById("root"));
root.render(<Harness />);

window.runTurnActivityLayoutChecks = async (cases) => {
  const results = [];
  for (const c of cases) {
    await window.__ipcResizeAndZoom(c.width, c.height, c.zoom);
    await sleep(60);

    // 1. 已完成场景：收起 -> 展开 -> 展开参数 -> 收起
    window.__turnActivityTest.setLiveMode(false);
    await sleep(40);
    const btn = () => document.querySelector("#msgActivity .trace-summary");
    if (btn().getAttribute("aria-expanded") === "true") {
      btn().click();
      await waitFor(() => !document.querySelector("#msgActivity .trace-body"), `${c.label} 复位收起`);
    }
    const before = measure();
    assertClose(before.msgW, before.preW, `${c.label} 含 pre/table 与普通消息宽度`);
    assertClose(before.msgL, before.preL, `${c.label} 含 pre/table 与普通消息左边界`);

    btn().click();
    await waitFor(() => Boolean(document.querySelector("#msgActivity .trace-body")), `${c.label} 展开时间线`);
    await sleep(230);
    const afterOpen = measure();
    assertClose(before.msgW, afterOpen.msgW, `${c.label} 展开后消息宽度`);
    assertClose(before.msgL, afterOpen.msgL, `${c.label} 展开后消息左边界`);
    assertClose(before.msgR, afterOpen.msgR, `${c.label} 展开后消息右边界`);
    assertClose(before.proseW, afterOpen.proseW, `${c.label} 展开后正文宽度`);
    assertClose(before.proseL, afterOpen.proseL, `${c.label} 展开后正文左边界`);
    assertClose(before.barH, afterOpen.barH, `${c.label} 展开后底栏高度`);
    if (afterOpen.traceRight !== null && afterOpen.traceRight > afterOpen.msgR + 1) {
      throw new Error(`${c.label} .trace-body 超出 .msg-row 右边界：${afterOpen.traceRight} > ${afterOpen.msgR}`);
    }
    const chevronTransform = getComputedStyle(document.querySelector("#msgActivity .activity-chevron")).transform;
    if (!chevronTransform || chevronTransform === "none") {
      throw new Error(`${c.label} 展开态箭头未旋转`);
    }

    // 展开工具参数 ToolDetail（含长命令 pre.trace-args）
    const argsBtn = document.querySelector("#msgActivity .trace-args-toggle");
    if (argsBtn && argsBtn.textContent.includes("参数")) {
      argsBtn.click();
      await sleep(30);
      const afterArgs = measure();
      assertClose(before.msgW, afterArgs.msgW, `${c.label} 展开参数后消息宽度`);
      assertClose(before.msgL, afterArgs.msgL, `${c.label} 展开参数后消息左边界`);
    }

    // 快速反复点击 6 次（35ms 间隔）
    for (let i = 0; i < 6; i++) {
      btn().click();
      await sleep(35);
    }
    await sleep(240);
    const afterBurst = measure();
    assertClose(before.msgW, afterBurst.msgW, `${c.label} 快速反复点击后消息宽度`);
    assertClose(before.msgL, afterBurst.msgL, `${c.label} 快速反复点击后消息左边界`);

    // 收回并核对终态几何
    if (btn().getAttribute("aria-expanded") === "true") {
      btn().click();
      await waitFor(() => !document.querySelector("#msgActivity .trace-body"), `${c.label} 收起完成`);
    }
    const afterClose = measure();
    assertClose(before.msgW, afterClose.msgW, `${c.label} 收起后消息宽度`);
    assertClose(before.msgL, afterClose.msgL, `${c.label} 收起后消息左边界`);

    // 2. 运行中场景（仅在基准与窄窗 150% DPI 验证动态追加步骤不触发高度动画）
    if (c.checkLive) {
      window.__turnActivityTest.setLiveMode(true);
      await sleep(50);
      const liveBefore = measure();
      btn().click();
      await waitFor(() => Boolean(document.querySelector("#msgActivity .trace-body")), `${c.label} 运行中展开`);
      await sleep(240);
      const liveOpen = measure();
      assertClose(liveBefore.msgW, liveOpen.msgW, `${c.label} 运行中展开消息宽度`);
      assertClose(liveBefore.summaryH, liveOpen.summaryH, `${c.label} 运行中状态条高度`);
      window.__turnActivityTest.appendLiveStep();
      await sleep(30);
      const collapseWrap = document.querySelector("#msgActivity .trace-panel-collapse");
      if (collapseWrap?.classList.contains("is-animating")) {
        throw new Error(`${c.label} 运行中新增工具步骤不得触发反复高度动画`);
      }
      assertClose(liveBefore.msgW, measure().msgW, `${c.label} 运行中追加步骤后消息宽度`);
    }

    // 3. 减少动态效果模式：点击立即切换
    if (c.checkReduced) {
      document.documentElement.dataset.reducedMotion = "on";
      if (btn().getAttribute("aria-expanded") === "true") {
        btn().click();
        await sleep(20);
        if (document.querySelector("#msgActivity .trace-body")) {
          throw new Error(`${c.label} 减少动态效果模式下收起必须立即卸载`);
        }
      }
      btn().click();
      await sleep(20);
      const wrap = document.querySelector("#msgActivity .trace-panel-collapse");
      if (!wrap || wrap.classList.contains("is-animating")) {
        throw new Error(`${c.label} 减少动态效果模式下展开不得播放动画`);
      }
      delete document.documentElement.dataset.reducedMotion;
    }

    results.push({ label: c.label, msgW: Math.round(before.msgW), barH: Math.round(before.barH) });
  }
  return results;
};
