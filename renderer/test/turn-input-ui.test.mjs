/**
 * 执行中改方向（停止当前轮并发送、外部引擎引导）渲染层回归：
 * - 纯逻辑：未了结操作的识别、状态文案、每种状态允许的处理、菜单项可用性判定；
 * - 结构：菜单项只出现在「更多」菜单里、不绑定快捷键、主操作仍是「加入队列」，
 *   草稿只在受理后清空，停止请求带上正在展示的轮次，引导按真实进度展示而不是按回执。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  pendingStopAndSend,
  replayedGuidanceNotice,
  replayedGuidanceOriginalLost,
  resolveStopAndSendGate,
  turnInputActionLabel,
  turnInputActions,
  turnInputStatus,
  visibleTurnInputOperations,
} from "../src/utils/turnInput.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const chatStage = readFileSync(join(root, "src/components/ChatStage.tsx"), "utf8");
const workbench = readFileSync(join(root, "src/stores/workbench.tsx"), "utf8");
const client = readFileSync(join(root, "src/api/client.ts"), "utf8");
const queueBar = readFileSync(join(root, "src/components/MessageQueueBar.tsx"), "utf8");
const styles = readFileSync(join(root, "src/styles/turn-input.css"), "utf8");

const NOW = Date.parse("2026-12-18T08:00:00.000Z");
const at = (secondsAgo) => new Date(NOW - secondsAgo * 1000).toISOString();
const operation = (overrides = {}) => ({
  requestId: "req-1", sessionId: "session-1", kind: "stop_and_send", targetTurnId: "turn-old", state: "settling",
  revision: 2, content: "改用本地缓存", queueRevision: 3, createdAt: at(60), updatedAt: at(30),
  ...overrides,
});
const snapshot = (operations, extra = {}) => ({
  sessionId: "session-1", revision: 1, turn: null, queueRevision: 3, queueCount: 0, queuePaused: null, operations, ...extra,
});
const gate = (overrides = {}) => {
  const turn = {
    sessionId: "session-1", turnId: "turn-old", revision: 1, guidance: "step", guidanceReady: true,
    canStopAndSend: true, canQueue: true,
  };
  return resolveStopAndSendGate({
    snapshot: snapshot([], { turn }), streaming: true, stopping: false, contentReady: true,
    plainText: true, orchestrationFree: true, interactive: true, ...overrides,
  });
};

test("只把未了结的停止当前轮并发送当作占位操作，已了结的记录不再阻塞队列", () => {
  const blocked = operation({ state: "blocked", reasonCode: "RESTART_INTERRUPTED" });
  assert.equal(pendingStopAndSend(snapshot([blocked])).requestId, "req-1");
  assert.equal(pendingStopAndSend(snapshot([operation({ state: "committed" })])), undefined);
  assert.equal(pendingStopAndSend(snapshot([operation({ kind: "guidance", state: "accepted" })])), undefined);
  assert.equal(pendingStopAndSend(null), undefined);
});

test("状态条展示未了结的、等待送达的与刚有结果的记录，久远的历史记录不再出现", () => {
  const waiting = operation({ state: "settling" });
  const committed = operation({ requestId: "req-2", state: "committed", content: undefined, updatedAt: at(120) });
  const stale = operation({ requestId: "req-3", state: "committed", content: undefined, updatedAt: at(3600) });
  const accepted = operation({ requestId: "req-4", kind: "guidance", state: "accepted", updatedAt: at(3600) });
  const delivered = operation({ requestId: "req-5", kind: "guidance", state: "delivered", content: undefined,
    updatedAt: at(60) });
  const oldDelivered = operation({ requestId: "req-6", kind: "guidance", state: "delivered", content: undefined,
    updatedAt: at(3600) });
  // 未送达/待核对的引导即使已过 10 分钟，也要保留到用户确认，避免在后台错过时找不到原文。
  const oldMissed = operation({ requestId: "req-7", kind: "guidance", state: "missed", content: "原文",
    updatedAt: at(3600) });
  const oldUncertain = operation({ requestId: "req-8", kind: "guidance", state: "uncertain", content: "原文",
    updatedAt: at(7200) });
  assert.deepEqual(visibleTurnInputOperations(
    snapshot([waiting, committed, stale, accepted, delivered, oldDelivered, oldMissed, oldUncertain]), NOW)
    .map((item) => item.requestId), ["req-1", "req-2", "req-4", "req-5", "req-7", "req-8"]);
  assert.deepEqual(visibleTurnInputOperations(null), []);
  // 内置引擎的引导在队列栏展示与处理，状态条不重复一份，也不提供「放回输入框」。
  const stepped = ["accepted", "delivered", "missed", "uncertain"].map((state) =>
    operation({ requestId: `step-${state}`, kind: "guidance", channel: "step", state, updatedAt: at(30) }));
  assert.deepEqual(visibleTurnInputOperations(snapshot([...stepped, accepted]), NOW).map((item) => item.requestId), ["req-4"]);
});

test("停止当前轮并发送的状态文案区分等待收尾、待核对与已了结，并带上需要核对的原因", () => {
  assert.deepEqual(turnInputStatus(operation({ state: "stopping" }), snapshot([])), { title: "正在停止当前轮，收尾后发送" });
  assert.deepEqual(turnInputStatus(operation({ state: "settling" }), snapshot([], { blocking: "仍有待处理的审批" })),
    { title: "等待当前操作收尾后发送", detail: "仍有待处理的审批" });
  assert.deepEqual(turnInputStatus(operation({ state: "starting" }), snapshot([])), { title: "正在发送" });
  assert.deepEqual(turnInputStatus(operation({ state: "committed" }), snapshot([])), { title: "已停止上一轮并发送这条消息" });
  assert.deepEqual(turnInputStatus(operation({ state: "cancelled" }), snapshot([])), { title: "已撤回，没有发送" });
  assert.deepEqual(turnInputStatus(operation({ state: "requeued" }), snapshot([])), { title: "已转为排队，排在队列末尾" });
  const blocked = (overrides) => turnInputStatus(operation({ state: "blocked", ...overrides }), snapshot([]));
  assert.deepEqual(blocked({ reasonCode: "ROUTE_CHANGED" }), { title: "没有发送，请核对后处理", detail: "等待期间执行配置或权限已变化" });
  assert.deepEqual(blocked({ reasonCode: "RESTART_INTERRUPTED" }), { title: "没有发送，请核对后处理", detail: "运行时已重启，没有自动补发" });
  assert.deepEqual(blocked({ reasonCode: "START_FAILED", message: "目标模型上下文不足" }),
    { title: "没有发送，请核对后处理", detail: "目标模型上下文不足" });
  assert.deepEqual(blocked({ reasonCode: "SETTLEMENT_BLOCKED" }), { title: "没有发送，请核对后处理", detail: "没有发送这条消息" });
});

test("引导按真实进度展示：受理只是排队，未送达与无法确认都保留原文供取回", () => {
  const guidance = (overrides) => turnInputStatus(operation({ kind: "guidance", ...overrides }), snapshot([]));
  assert.deepEqual(guidance({ state: "pending" }), { title: "正在向当前轮次发送引导" });
  assert.deepEqual(guidance({ state: "accepted" }), { title: "引导已排队，本轮下个步骤送达" });
  assert.deepEqual(guidance({ state: "delivered" }), { title: "引导已送达本轮" });
  assert.deepEqual(guidance({ state: "missed" }), { title: "本轮已结束，这条引导没有送达" });
  assert.deepEqual(guidance({ state: "uncertain", reasonCode: "DELIVERY_UNKNOWN" }),
    { title: "无法确认这条引导是否送达", detail: "运行时已重启，请查看本轮回复" });
  assert.deepEqual(guidance({ state: "uncertain" }), { title: "无法确认这条引导是否送达", detail: "请查看本轮回复" });
  // 引擎在回执前断开：说明具体原因，而不是误报成运行时重启。
  assert.deepEqual(guidance({ state: "uncertain", reasonCode: "DELIVERY_UNKNOWN", message: "引擎在回执前断开，无法确认这条引导是否已送达。" }),
    { title: "无法确认这条引导是否送达", detail: "引擎在回执前断开，无法确认这条引导是否已送达。" });
  // 受理后不能撤回；有结果后可以放回输入框或确认。
  assert.deepEqual(turnInputActions("accepted", "guidance"), []);
  assert.deepEqual(turnInputActions("pending", "guidance"), []);
  assert.deepEqual(turnInputActions("delivered", "guidance"), ["acknowledge"]);
  assert.deepEqual(turnInputActions("missed", "guidance"), ["restore", "acknowledge"]);
  assert.deepEqual(turnInputActions("uncertain", "guidance"), ["restore", "acknowledge"]);
  assert.equal(turnInputActionLabel("restore", "missed"), "放回输入框");
});

test("每种状态只提供运行时允许的处理：等待中可取消，待核对可重试、排队或撤回，已了结只需确认", () => {
  for (const state of ["stopping", "settling", "starting"]) assert.deepEqual(turnInputActions(state, "stop_and_send"), ["cancel"]);
  assert.deepEqual(turnInputActions("blocked", "stop_and_send"), ["retry", "requeue", "cancel"]);
  for (const state of ["committed", "cancelled", "requeued"]) {
    assert.deepEqual(turnInputActions(state, "stop_and_send"), ["acknowledge"]);
  }
  assert.equal(turnInputActionLabel("cancel", "settling"), "取消待发");
  assert.equal(turnInputActionLabel("cancel", "blocked"), "撤回");
  assert.equal(turnInputActionLabel("retry", "blocked"), "重试");
  assert.equal(turnInputActionLabel("requeue", "blocked"), "转为排队");
  assert.equal(turnInputActionLabel("acknowledge", "committed"), "知道了");
});

test("菜单项只在轮次可停止、内容为纯文本且没有编排时可用，并说明不可用的原因", () => {
  assert.deepEqual(gate(), { allowed: true });
  const rejects = [
    [{ interactive: false }, /同步会话状态/u],
    [{ streaming: false }, /没有可停止的轮次/u],
    [{ stopping: true }, /没有可停止的轮次/u],
    [{ snapshot: null }, /尚未同步/u],
    [{ snapshot: snapshot([], { turn: null }) }, /尚未同步/u],
    [{ plainText: false }, /纯文本/u],
    [{ orchestrationFree: false }, /编排执行中/u],
    [{ contentReady: false }, /请输入停止后要发送的内容/u],
  ];
  for (const [overrides, reason] of rejects) {
    const result = gate(overrides);
    assert.equal(result.allowed, false, JSON.stringify(overrides));
    assert.match(result.reason, reason);
  }
  for (const [reasonCode, expected] of [
    ["TURN_CHANGED", /已在停止/u], ["OPERATION_ACTIVE", /在处理/u], ["SETTLEMENT_BLOCKED", /收尾/u],
  ]) {
    const turn = { sessionId: "session-1", turnId: "turn-old", revision: 1, guidance: "step", guidanceReady: true,
      canStopAndSend: false, canQueue: true, reason: reasonCode };
    const result = gate({ snapshot: snapshot([], { turn }) });
    assert.equal(result.allowed, false, reasonCode);
    assert.match(result.reason, expected);
  }
  // 运行时说不能登记时，即使本地其他条件都满足也不放行。
  const turn = { sessionId: "session-1", turnId: "turn-old", revision: 1, guidance: "step", guidanceReady: true,
    canStopAndSend: false, canQueue: true };
  assert.match(gate({ snapshot: snapshot([], { turn }) }).reason, /不能登记/u);
});

test("「停止当前轮并发送」只在更多菜单里提供，不绑定快捷键，主操作仍是加入队列", () => {
  assert.match(chatStage, /className="composer-more-menu"/u);
  assert.match(chatStage, /role="menuitem"[\s\S]{0,400}?停止当前轮并发送/u);
  const keyDown = chatStage.slice(chatStage.indexOf("const handleKeyDown = ("),
    chatStage.indexOf("const handleFilesSelected"));
  assert.ok(!keyDown.includes("handleStopAndSend"), "停止当前轮并发送不得绑定快捷键");
  assert.equal(chatStage.split("void handleStopAndSend()").length - 1, 1, "只能从菜单项触发");
  assert.match(chatStage, /aria-label=\{composerDraftOnly \? "仅保留草稿" : sending \? "正在发送" : shouldQueue \? "加入队列"/u, "不支持引导时主操作仍是加入队列");
  assert.match(chatStage, /title=\{composerDraftOnlyHint \?\? \(shouldQueue \? "加入队列 \(Enter\)"/u);
  // 菜单项置灰时说明原因，而不是静默不可点。
  assert.match(chatStage, /title=\{stopAndSendHint\}/u);
  assert.match(styles, /\.composer-more-menu\s*\{/u);
  assert.match(styles, /\.turn-input\s*\{/u);
});

test("受理后才清空草稿：被拒绝时原文回到输入框，目标轮次与队列版本取自用户看到的那一份", () => {
  const start = workbench.indexOf("const stopAndSend = useCallback(");
  const end = workbench.indexOf("const resolveTurnInput = useCallback(");
  const body = workbench.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.match(body, /expectedTurnId: targetTurnId/u);
  // 同会话优先使用本窗口已展示的最新队列版本，避免刚加入队列后首次「停止当前轮并发送」误报版本冲突。
  assert.match(body, /queue\?\.sessionId === targetSessionId \? queue\.revision : snapshot\.queueRevision/u);
  assert.match(body, /expectedQueueRevision,/u);
  // 被拒绝与前置条件不满足都恢复草稿；受理路径上不出现恢复。
  assert.match(body, /if \(!targetSessionId \|\| targetSessionId !== activeSessionIdRef\.current \|\| !targetTurnId \|\| !content \|\| !snapshot\) \{\s*restoreTextIfNeeded\(\);/u);
  assert.match(body, /catch \(error\) \{\s*confirmRequest\("stop", error\);[\s\S]{0,200}restoreTextIfNeeded\(\);/u);
  assert.match(chatStage, /await stopAndSend\(content, \{\s*restoreTextOnFailure: true/u);
  assert.match(chatStage, /const restoredText = inputText;[\s\S]{0,600}await stopAndSend\(content/u, "先记住原文再清空输入框");
  // 响应丢失时按请求标识核对，不直接当作失败让用户重提；相同内容重试复用同一标识。
  assert.match(body, /apiClient\.getTurnInputOperation\(targetSessionId, requestId\)/u);
  assert.match(body, /requestIdFor\("stop", `\$\{targetSessionId\}\\n\$\{targetTurnId\}\\n\$\{content\}`\)/u);
  // 运行时明确拒绝后才丢弃标识；连接失败时保留。
  assert.match(workbench, /if \(!\(error instanceof ApiError\) \|\| error\.reason\) unconfirmedRequests\.current\.delete\(kind\)/u);
});

test("处理记录时撤回或放回输入框都把原文回到草稿，输入框已有内容时不覆盖", () => {
  const start = workbench.indexOf("const resolveTurnInput = useCallback(");
  const end = workbench.indexOf("const sendMessage = useCallback(");
  const body = workbench.slice(start, end);
  assert.match(body, /action === "cancel" && operation\.content && !composerTextStore\.getText\(draftKey\)\.trim\(\)/u);
  assert.match(body, /if \(action === "restore"\) \{[\s\S]{0,700}composerTextStore\.getText\(draftKey\)\.trim\(\)\) \{[\s\S]{0,200}return false;/u);
  assert.match(body, /composerTextStore\.restore\(draftKey, \{ text: recorded\.content, quotes: \[\] \}\);/u);
});

test("只停止带上正在展示的轮次，轮次已变化时按已收尾处理而不是报错", () => {
  assert.match(workbench, /const targetSessionId = activeSessionId;[\s\S]{0,400}apiClient\.abortSession\(targetSessionId, targetTurnId\)/u);
  assert.match(client, /public abortSession\(sessionId: string, turnId\?: string\)/u);
  assert.match(client, /body: JSON\.stringify\(\{ turnId \}\)/u);
  assert.match(workbench, /err\.reason === "TURN_CHANGED"[\s\S]{0,200}当前任务已收尾，无需重复停止/u);
});

test("引导带请求标识并要求不降级；引导按钮以运行时给出的就绪状态为准", () => {
  const start = workbench.indexOf("const sendGuidance = useCallback(");
  const end = workbench.indexOf("const stopAndSend = useCallback(");
  const body = workbench.slice(start, end);
  assert.match(body, /requestId: requestIdFor\("guide", /u);
  assert.match(body, /fallback: "reject"/u);
  // 受理不等于送达：失败时恢复草稿，结果由状态条展示。
  assert.match(body, /catch \(error\) \{\s*confirmRequest\("guide", error\);[\s\S]{0,200}restoreTextIfNeeded\(\);/u);
  assert.match(chatStage, /const canGuide = guidanceReady && steeringSupported && \(turnInput\?\.turn\?\.guidanceReady \?\? true\)/u);
  // 只有实时引导按回执报告进度；内置引擎仍按「已安排引导」提示，进度看队列栏。
  const guide = chatStage.slice(chatStage.indexOf("const handleGuide = async () => {"),
    chatStage.indexOf("const stopAndSendGate = resolveStopAndSendGate("));
  assert.match(guide, /const steered = result\.operation\?\.channel === "steer" \? result\.operation : undefined;/u);
  assert.match(guide, /steered\?\.state === "accepted"[\s\S]{0,200}本轮下个步骤送达/u);
  assert.match(guide, /steered\?\.state === "delivered"[\s\S]{0,120}引导已送达当前轮次/u);
  // 引擎读到引导后断开：不当作被拒绝，提示核对，原文留在状态条。
  assert.match(guide, /steered\?\.state === "uncertain"[\s\S]{0,200}无法确认这条引导是否已送达/u);
  assert.match(guide, /activeHarness === "creaone-native"[\s\S]{0,120}已安排引导当前轮次/u);
  // 重试命中原记录时不按「已安排引导」提示，由 sendGuidance 如实说明原结果。
  assert.match(guide, /if \(result && !result\.replayed\) \{/u);
  assert.match(body, /if \(result\.replayed && result\.operation\) \{[\s\S]{0,260}replayedGuidanceNotice\(result\.operation, lost\), "info"\)/u);
});

test("重试命中原记录：原文已无处可取时放回输入框，否则指向仍在展示它的位置", () => {
  const record = (overrides) => ({ requestId: "req-1", sessionId: "session-1", kind: "guidance", targetTurnId: "turn-old",
    state: "missed", revision: 3, queueRevision: 4, createdAt: at(60), updatedAt: at(30), ...overrides });
  const queue = (ids) => ({ sessionId: "session-1", revision: 4, paused: null,
    items: ids.map((id) => ({ id, kind: "message", input: { content: "只列名称" } })) });
  const result = (operation, ids = [], replayed = true) =>
    ({ sessionId: "session-1", turnId: "turn-old", mode: "live", operation, queue: queue(ids), ...(replayed ? { replayed: true } : {}) });
  // 撤回并确认后：记录已无正文，队列条也已移除，原文只能回到输入框。
  assert.equal(replayedGuidanceOriginalLost(result(record({ channel: "step", content: undefined })), "req-1"), true);
  // 内置引导未送达且队列条仍在：从队列处理，不放回输入框，避免重复。
  assert.equal(replayedGuidanceOriginalLost(result(record({ channel: "step" }), ["req-1"]), "req-1"), false);
  // 实时引导：记录仍带原文且提示还在展示时限内时由状态条提供「放回输入框」。
  assert.equal(replayedGuidanceOriginalLost(result(record({ channel: "steer", content: "只列名称" })), "req-1", NOW), false);
  // 确认后正文清除，或提示已过展示时限（状态条不再显示）时，同样放回输入框。
  assert.equal(replayedGuidanceOriginalLost(result(record({ channel: "steer", content: undefined, state: "uncertain" })), "req-1", NOW), true);
  // 未确认的实时引导即使提示超过旧时限，仍能取回原文，不算丢失。
  assert.equal(replayedGuidanceOriginalLost(result(record({ channel: "steer", content: "只列名称", updatedAt: at(3600) })), "req-1", NOW), false);
  // 已送达或不是重试：没有需要取回的原文。
  assert.equal(replayedGuidanceOriginalLost(result(record({ channel: "steer", state: "delivered", content: undefined })), "req-1", NOW), false);
  assert.equal(replayedGuidanceOriginalLost(result(record({ channel: "steer" }), [], false), "req-1", NOW), false);
  assert.match(replayedGuidanceNotice(record({ channel: "step", content: undefined }), true), /没有重复加入；原文已放回输入框/u);
  assert.match(replayedGuidanceNotice(record({ channel: "step" }), false), /仍保留在队列中/u);
  assert.match(replayedGuidanceNotice(record({ channel: "steer" }), false), /上方提示中取回/u);
  assert.match(replayedGuidanceNotice(record({ channel: "steer", state: "uncertain" }), false), /请查看本轮回复；本次没有重复发送/u);
  assert.match(replayedGuidanceNotice(record({ state: "delivered", content: undefined }), false), /之前已送达，本次没有重复发送/u);
});

test("轮次能力与操作变化都有订阅，重连与回到窗口时重新读取；未了结时原队列不能继续", () => {
  assert.match(client, /bind\("turn_input_capabilities_changed", handlers\.onTurnInputCapabilitiesChanged\)/u);
  assert.match(client, /bind\("turn_input_changed", handlers\.onTurnInputChanged\)/u);
  assert.match(workbench, /onTurnInputCapabilitiesChanged: \(\) => \{[\s\S]*?if \(activeSessionIdRef\.current !== sid\) return;[\s\S]*?void refreshTurnInput\(sid\)/u);
  assert.match(workbench, /onTurnInputChanged: \(\) => \{[\s\S]*?if \(activeSessionIdRef\.current !== sid\) return;[\s\S]*?void refreshTurnInput\(sid\)/u);
  assert.match(workbench, /onOpen: \(\) => \{\s*if \(activeSessionIdRef\.current !== sid\) return;\s*void refreshQueue\(sid\);\s*void refreshTurnInput\(sid\);/u);
  assert.match(workbench, /const unsubscribe = window\.creaoneHost\?\.onActivityChanged[\s\S]{0,600}\[activeSessionId, runtimeStatus, refreshApprovalsFromSignal, refreshTurnInput\]/u);
  assert.match(chatStage, /priorityPending=\{Boolean\(pendingStopAndSend\(turnInput\)\)\}/u);
  assert.match(queueBar, /disabled=\{busy \|\| !!draft \|\| priorityPending/u);
  // 契约里的原因码要透传到界面，界面按原因码而不是文案处理（允许附带可选 data 载荷）。
  assert.match(client, /throw new ApiError\(code, message, response\.status, payload\?\.reason(?:,\s*payload\?\.data)?\)/u);
});
