import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  MAX_CACHE_RECONCILE_PAGES,
  reconcileCachedTimeline,
  reconcileHistoryWithLiveTurnState,
  SessionLoadEpoch,
  SessionMessageCache,
  SessionTurnRuntimeState
} from "../src/utils/sessionMessages.ts";
import {
  computeBottomScrollTarget,
  resolveFollowOnNewContent,
  resolveScrollEventState,
  shouldCaptureChatScroll,
  shouldFollowChatBottom
} from "../src/utils/chatScroll.ts";

function entry(id) {
  return { id, role: "user", content: id, createdAt: "2026-12-20T00:00:00.000Z" };
}

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("会话消息缓存按 LRU 淘汰，并只返回目标会话自己的快照", () => {
  const cache = new SessionMessageCache(2);
  cache.set("a", { liveEntries: [entry("a1")], history: { before: 1, pages: [] } });
  cache.set("b", { liveEntries: [entry("b1")], history: { before: 2, pages: [] } });
  assert.equal(cache.get("a")?.liveEntries[0].id, "a1");
  cache.set("c", { liveEntries: [entry("c1")], history: { before: 3, pages: [] } });
  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a")?.liveEntries[0].id, "a1");
  assert.equal(cache.get("c")?.liveEntries[0].id, "c1");
});

test("A→B→A 期间旧 A 请求的代次不能覆盖当前 A 请求", () => {
  const epoch = new SessionLoadEpoch();
  epoch.activate("a");
  const firstA = epoch.begin("a");
  epoch.activate("b");
  const b = epoch.begin("b");
  epoch.activate("a");
  const latestA = epoch.begin("a");
  assert.equal(epoch.isCurrent(firstA), false);
  assert.equal(epoch.isCurrent(b), false);
  assert.equal(epoch.isCurrent(latestA), true);
});

test("缓存尚未接到最新页时返回空，避免先跳到中间旧页", () => {
  const cached = {
    liveEntries: [entry("m2"), entry("m3")],
    history: { before: 0, pages: [[entry("m1")]] }
  };
  const result = reconcileCachedTimeline(cached, [{
    entries: [entry("m6"), entry("m7")],
    before: 40
  }], false);
  assert.equal(result, null);
});

test("沿游标补齐后一次性拼接缓存与权威尾页，不重复旧消息", () => {
  const cached = {
    liveEntries: [entry("m2"), entry("m3")],
    history: { before: 0, pages: [[entry("m1")]] }
  };
  const result = reconcileCachedTimeline(cached, [
    { entries: [entry("m6"), entry("m7")], before: 40 },
    { entries: [entry("m4"), entry("m5")], before: 20 },
    { entries: [entry("m2"), entry("m3")], before: 0 }
  ], false);
  assert.ok(result);
  assert.deepEqual(result.liveEntries.map(item => item.id), ["m6", "m7"]);
  assert.deepEqual(
    result.history.pages.flat().map(item => item.id),
    ["m1", "m2", "m3", "m4", "m5"]
  );
  assert.equal(result.history.before, 0);
  const ids = result.history.pages.flat().concat(result.liveEntries).map(item => item.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("游标耗尽仍没有交集时丢弃过期缓存，整体使用权威分页", () => {
  const cached = {
    liveEntries: [entry("deleted-1")],
    history: { before: 99, pages: [[entry("deleted-2")]] }
  };
  const result = reconcileCachedTimeline(cached, [
    { entries: [entry("n3"), entry("n4")], before: 20 },
    { entries: [entry("n1"), entry("n2")], before: null }
  ], true);
  assert.ok(result);
  assert.deepEqual(
    result.history.pages.flat().map(item => item.id),
    ["n1", "n2"]
  );
  assert.deepEqual(result.liveEntries.map(item => item.id), ["n3", "n4"]);
  assert.equal(result.history.before, null);
});

test("聊天骨架只看消息就绪，审批未知时仍门禁发送与排队入口", () => {
  const chat = read("../src/components/ChatStage.tsx");
  const store = read("../src/stores/workbench.tsx");
  assert.match(chat, /\{loadingSessionMessages \? \(\s*<div className="chat-skeleton"/);
  assert.match(chat, /const sessionInteractionBlocked = loadingSessionData[\s\S]*approvalLoadState !== "ready"/);
  assert.match(chat, /const handleSubmit = \(\) => \{\s*if \(runtimeStatus !== "online" \|\| sessionInteractionBlocked(?: \|\| composerDraftOnly)?\) return;/);
  assert.match(chat, /disabled=\{[\s\S]*sessionInteractionBlocked/);
  assert.match(store, /const approvalsTask = syncPendingApprovalsWithOutcome\(sessionId\);/);
});

test("消息快照只在审批列表已确认时收敛历史卡片，加载中不把未知当成空列表", () => {
  const store = read("../src/stores/workbench.tsx");
  assert.match(
    store,
    /approvalLoadStateRef\.current === "ready"\s*\? reconcileChatEntriesWithActiveApprovals\(reconciled\.entries, pendingApprovalsRef\.current\)\s*: reconciled\.entries/u
  );
  assert.match(
    store,
    /setPendingApprovals\(next\);\s*setApprovalLoadState\("ready"\);\s*setResolvingApprovalIds/u
  );
});

test("发送后 A→B→A 按会话+类型+turnId 仅去重本地临时用户消息，不误合并导入/引导/未确认草稿", () => {
  const cached = {
    liveEntries: [
      { id: "user-opt-1", role: "user", turnId: "t1", content: "提问1", toolCalls: [], approvals: [] },
      { id: "turn-t1", role: "assistant", turnId: "t1", content: "回复1", toolCalls: [], approvals: [] }
    ],
    history: { before: null, pages: [] }
  };
  const reconciled = reconcileCachedTimeline(cached, [
    {
      entries: [
        { id: "ev-uuid-1", role: "user", turnId: "t1", content: "提问1", toolCalls: [], approvals: [] },
        { id: "turn-t1", role: "assistant", turnId: "t1", content: "回复1", toolCalls: [], approvals: [] }
      ],
      before: null
    }
  ], true, "session-a");
  assert.ok(reconciled);
  assert.deepEqual(reconciled.history.pages, []);
  assert.deepEqual(reconciled.liveEntries.map(item => item.id), ["ev-uuid-1", "turn-t1"]);

  // 导入历史与未确认草稿（无 turnId）不得被 turnId 兜底误合并
  const withImportedAndDraft = {
    liveEntries: [
      { id: "imp-1", role: "user", turnId: "t1", imported: true, content: "导入1", toolCalls: [], approvals: [] },
      { id: "user-opt-draft", role: "user", content: "未确认草稿", toolCalls: [], approvals: [] },
      { id: "user-opt-2", role: "user", turnId: "t2", content: "已确认2", toolCalls: [], approvals: [] }
    ],
    history: { before: null, pages: [] }
  };
  const preserved = reconcileCachedTimeline(withImportedAndDraft, [
    {
      entries: [
        { id: "ev-uuid-2", role: "user", turnId: "t2", content: "已确认2", toolCalls: [], approvals: [] },
        { id: "turn-t2", role: "assistant", turnId: "t2", content: "回复2", toolCalls: [], approvals: [] }
      ],
      before: 10
    }
  ], false, "session-a");
  assert.ok(preserved);
  assert.deepEqual(
    preserved.history.pages.flat().map(item => item.id),
    ["imp-1", "user-opt-draft"]
  );
  assert.deepEqual(preserved.liveEntries.map(item => item.id), ["ev-uuid-2", "turn-t2"]);

  // 同一轮的多条引导（服务端不同 event ID）不会被误合并
  const guideCache = {
    liveEntries: [
      { id: "ev-guide-1", role: "user", turnId: "t3", content: "引导1", toolCalls: [], approvals: [] },
      { id: "ev-guide-2", role: "user", turnId: "t3", content: "引导2", toolCalls: [], approvals: [] }
    ],
    history: { before: null, pages: [] }
  };
  const guideMerged = reconcileCachedTimeline(guideCache, [
    {
      entries: [
        { id: "ev-guide-2", role: "user", turnId: "t3", content: "引导2", toolCalls: [], approvals: [] },
        { id: "ev-guide-3", role: "user", turnId: "t3", content: "引导3", toolCalls: [], approvals: [] }
      ],
      before: 20
    }
  ], false, "session-a");
  assert.ok(guideMerged);
  assert.deepEqual(guideMerged.history.pages.flat().map(item => item.id), ["ev-guide-1"]);
  assert.deepEqual(guideMerged.liveEntries.map(item => item.id), ["ev-guide-2", "ev-guide-3"]);
});

test("后台新增超过追赶上限 5 页时仅展示权威新页并保留向上翻页游标，不拼不连续区段", () => {
  assert.equal(MAX_CACHE_RECONCILE_PAGES, 5);
  const cached = {
    liveEntries: [entry("old-1")],
    history: { before: 0, pages: [] }
  };
  const fetchedFivePages = Array.from({ length: 5 }, (_, idx) => ({
    entries: [entry(`new-${5 - idx}`)],
    before: (5 - idx) * 10
  }));
  assert.equal(reconcileCachedTimeline(cached, fetchedFivePages, false, "s1"), null);
  const fallback = reconcileCachedTimeline(cached, fetchedFivePages, true, "s1");
  assert.ok(fallback);
  assert.equal(fallback.history.before, 10);
  const ids = fallback.history.pages.flat().concat(fallback.liveEntries).map(item => item.id);
  assert.deepEqual(ids, ["new-1", "new-2", "new-3", "new-4", "new-5"]);
  assert.equal(ids.includes("old-1"), false);
});

test("旧历史响应晚到时序 1：新轮开始并进入停止态后，旧响应不能清空 active/stopping 或流式正文", () => {
  const runtimeState = new SessionTurnRuntimeState();
  const snapBefore = runtimeState.snapshot("s1");
  runtimeState.markTurnStarted("s1", "t-new");
  runtimeState.markTurnStopping("s1", "t-new");

  const merged = reconcileHistoryWithLiveTurnState({
    sessionId: "s1",
    requestSnapshot: snapBefore,
    runtimeState,
    currentEntries: [
      { id: "ev-u-new", role: "user", turnId: "t-new", content: "新提问", toolCalls: [], approvals: [], createdAt: "2026-12-20T00:01:00.000Z" },
      { id: "turn-t-new", role: "assistant", turnId: "t-new", content: "流式内容...", isStreaming: true, toolCalls: [], approvals: [], createdAt: "2026-12-20T00:01:01.000Z" }
    ],
    reloadedEntries: [
      { id: "ev-u-old", role: "user", turnId: "t-old", content: "旧提问", toolCalls: [], approvals: [], createdAt: "2026-12-20T00:00:00.000Z" },
      { id: "turn-t-old", role: "assistant", turnId: "t-old", content: "旧回复", isStreaming: false, toolCalls: [], approvals: [], createdAt: "2026-12-20T00:00:01.000Z" }
    ]
  });

  assert.equal(merged.stale, true);
  assert.equal(merged.streamingTurnId, "t-new");
  assert.equal(merged.stoppingTurnId, "t-new");
  assert.ok(merged.entries.some(item => item.id === "turn-t-new" && item.content === "流式内容..." && item.isStreaming));
  assert.ok(merged.entries.some(item => item.id === "ev-u-new"));
});

test("旧历史响应晚到时序 2：新轮结束后，旧运行中快照不能恢复为运行态", () => {
  const runtimeState = new SessionTurnRuntimeState();
  runtimeState.markTurnStarted("s1", "t-run");
  const snapWhileRunning = runtimeState.snapshot("s1");
  runtimeState.markTurnEnded("s1", "t-run");

  const merged = reconcileHistoryWithLiveTurnState({
    sessionId: "s1",
    requestSnapshot: snapWhileRunning,
    runtimeState,
    currentEntries: [
      { id: "turn-t-run", role: "assistant", turnId: "t-run", content: "已完成正文", isStreaming: false, finishReason: "stop", toolCalls: [], approvals: [] }
    ],
    reloadedEntries: [
      { id: "turn-t-run", role: "assistant", turnId: "t-run", content: "旧半截正文", isStreaming: true, toolCalls: [], approvals: [] }
    ]
  });

  assert.equal(merged.stale, true);
  assert.equal(merged.streamingTurnId, null);
  assert.equal(merged.stoppingTurnId, null);
  assert.equal(merged.entries[0].isStreaming, false);
  assert.equal(merged.entries[0].content, "已完成正文");
});

test("上滚阅读时不跳底，原本贴底时才跟随新输出，且加载骨架期间不覆写滚动位置", () => {
  assert.equal(shouldCaptureChatScroll(true), false);
  assert.equal(shouldCaptureChatScroll(false), true);
  assert.equal(shouldFollowChatBottom(1), true);
  assert.equal(shouldFollowChatBottom(1.5), true);
  assert.equal(shouldFollowChatBottom(40), false);
  assert.equal(shouldFollowChatBottom(240), false);
  assert.equal(computeBottomScrollTarget(1200, 600, 600), null);
  assert.equal(computeBottomScrollTarget(1200, 600, 599.2), null);
  assert.equal(computeBottomScrollTarget(1200, 600, 520), 600);
  // 编程式贴底滚动在 Windows 125%/150% 缩放亚像素偏差下不误判离底
  assert.deepEqual(
    resolveScrollEventState({
      prevScrollTop: 580,
      nextScrollTop: 598.6,
      scrollHeight: 1200,
      clientHeight: 600,
      expectedProgrammaticTop: 600,
      prevStickToBottom: true,
    }),
    { stickToBottom: true, historyJumps: "hidden", consumedProgrammatic: true },
  );
  // 面板切换导致重排，浏览器把滚动位置限制到新底部。
  assert.deepEqual(resolveScrollEventState({
    prevScrollTop: 600, nextScrollTop: 0, scrollHeight: 600, clientHeight: 600,
    expectedProgrammaticTop: null, prevStickToBottom: true,
  }), { stickToBottom: true, historyJumps: "hidden", consumedProgrammatic: false });
  // 用户主动上滚时立即关闭贴底跟随，不被拉回底部
  assert.deepEqual(
    resolveScrollEventState({
      prevScrollTop: 600,
      nextScrollTop: 560,
      scrollHeight: 1200,
      clientHeight: 600,
      expectedProgrammaticTop: null,
      prevStickToBottom: true,
    }),
    { stickToBottom: false, historyJumps: "latest", consumedProgrammatic: false },
  );
  assert.equal(
    resolveFollowOnNewContent({ sessionChanged: false, loadingSessionMessages: false, stickToBottom: false }),
    "preserve-position"
  );
  assert.equal(
    resolveFollowOnNewContent({ sessionChanged: false, loadingSessionMessages: false, stickToBottom: true }),
    "follow-bottom"
  );
  assert.equal(
    resolveFollowOnNewContent({ sessionChanged: true, loadingSessionMessages: true, stickToBottom: false }),
    "skip"
  );
});

test("加载失败不写空快照覆盖有效缓存，删除会话和工作空间清理缓存与代次", () => {
  const store = read("../src/stores/workbench.tsx");
  assert.match(store, /if \(!activeSessionId \|\| loadingSessionMessages \|\| !hydratedSessionIdsRef\.current\.has\(activeSessionId\)\) return;/u);
  assert.match(store, /hydratedSessionIdsRef\.current\.add\(sessionId\);/u);
  assert.match(store, /hydratedSessionIdsRef\.current\.add\(created\.id\);/u);
  assert.match(store, /sessionMessageCacheRef\.current!\.delete\(sid\);\s*hydratedSessionIdsRef\.current\.delete\(sid\);\s*sessionTurnRuntimeRef\.current!\.deleteSession\(sid\);/u);
  assert.match(store, /pagesFetched < MAX_CACHE_RECONCILE_PAGES/u);
});

test("导入会话在切换前记录旧会话 ID，避免把旧消息错写进新会话缓存", () => {
  const store = read("../src/stores/workbench.tsx");
  // resetActiveSessionData 用显式归属会话写缓存，未传入时回退到当前活跃会话。
  assert.match(
    store,
    /const ownerSessionId = cacheSessionId === undefined \? activeSessionIdRef\.current : cacheSessionId;/u
  );
  // 导入流程必须在 switchActiveSessionId 之前保存旧会话 ID，并把它传给重置。
  assert.match(
    store,
    /const previousSessionId = activeSessionIdRef\.current;\s*switchActiveSessionId\(session\.id\);[\s\S]*?resetActiveSessionData\(previousSessionId\);/u
  );
});

test("审批快照拉取失败后有界退避自动重试，并提供手动重新检查入口", () => {
  const store = read("../src/stores/workbench.tsx");
  const chat = read("../src/components/ChatStage.tsx");
  // 首次详情加载失败即安排退避重试，而不是只等窗口重新聚焦。
  assert.match(store, /const approvalsReady = Boolean\(outcome\?\.applied\);/u);
  assert.match(store, /approvalSnapshotRef\.current!\.markLoadError\(/u);
  assert.match(store, /scheduleApprovalResync\(sessionId\);/u);
  // 重试有界且失败后收敛为 error，保留手动入口。
  assert.match(store, /const APPROVAL_RESYNC_DELAYS = \[500, 1000, 2000\] as const;/u);
  // 切换会话和重置都会取消待执行的重试。
  assert.match(store, /const switchActiveSessionId = useCallback\(\(nextId: string \| null\) => \{\s*selectionRevision\.current\+\+;\s*clearApprovalResync\(\);/u);
  // 发送门禁保持不变：审批未 ready 时仍禁止发送。
  assert.match(chat, /approvalLoadState !== "ready"/u);
  assert.match(chat, /className="approval-sync-retry" onClick=\{recheckApprovals\}/u);
});

test("新建会话复用审批重试与提示，不再只查一次就卡住发送", () => {
  const store = read("../src/stores/workbench.tsx");
  // 集中式首次审批拉取：失败进入 error 并安排有界重试。
  assert.match(store, /const primeSessionApprovals = useCallback\(\(sessionId: string\) => \{/u);
  assert.match(store, /setApprovalLoadState\("error"\);\s*scheduleApprovalResync\(sessionId\);/u);
  // SSE 建连与新建会话都复用同一条路径。
  assert.match(store, /primeSessionApprovals\(sid\);/u);
  assert.match(store, /primeSessionApprovals\(created\.id\);/u);
});

test("旧历史响应晚到且完全不含刚完成的实时轮次时，保留新提问与完整回答且保持终态", () => {
  const runtimeState = new SessionTurnRuntimeState();
  const snapBefore = runtimeState.snapshot("s1");
  runtimeState.noteTurnActivity("s1", "t-done");
  runtimeState.markTurnStarted("s1", "t-done");
  runtimeState.markTurnEnded("s1", "t-done");

  const merged = reconcileHistoryWithLiveTurnState({
    sessionId: "s1",
    requestSnapshot: snapBefore,
    runtimeState,
    currentEntries: [
      { id: "ev-u-old", role: "user", turnId: "t-old", content: "旧提问", eventSeq: 1, toolCalls: [], approvals: [], createdAt: "2026-12-20T00:00:00.000Z" },
      { id: "turn-t-old", role: "assistant", turnId: "t-old", content: "旧回答", eventSeq: 2, isStreaming: false, finishReason: "stop", toolCalls: [], approvals: [], createdAt: "2026-12-20T00:00:01.000Z" },
      { id: "user-t-done", role: "user", turnId: "t-done", content: "新提问", toolCalls: [], approvals: [], createdAt: "2026-12-20T00:01:00.000Z" },
      { id: "turn-t-done", role: "assistant", turnId: "t-done", content: "完整回答", isStreaming: false, finishReason: "stop", toolCalls: [], approvals: [], createdAt: "2026-12-20T00:01:01.000Z" }
    ],
    reloadedEntries: [
      { id: "ev-u-old", role: "user", turnId: "t-old", content: "旧提问", eventSeq: 1, toolCalls: [], approvals: [], createdAt: "2026-12-20T00:00:00.000Z" },
      { id: "turn-t-old", role: "assistant", turnId: "t-old", content: "旧回答", eventSeq: 2, isStreaming: false, finishReason: "stop", toolCalls: [], approvals: [], createdAt: "2026-12-20T00:00:01.000Z" }
    ]
  });

  assert.equal(merged.stale, true);
  assert.equal(merged.streamingTurnId, null);
  assert.equal(merged.stoppingTurnId, null);
  assert.deepEqual(merged.entries.map(item => item.id), ["ev-u-old", "turn-t-old", "user-t-done", "turn-t-done"]);
  assert.equal(merged.entries[3].content, "完整回答");
  assert.equal(merged.entries[3].isStreaming, false);
  assert.equal(merged.entries[3].finishReason, "stop");

  // replayGap / turn_completed 立即触发的 preserveHistory 补拉可能拍到结束后的 epoch，
  // 此时若返回不含刚完成轮次的滞后快照，仍不得抹除本进程已收到的实时轮次。
  const snapAfterEnd = runtimeState.snapshot("s1");
  const laggyReload = reconcileHistoryWithLiveTurnState({
    sessionId: "s1",
    requestSnapshot: snapAfterEnd,
    runtimeState,
    preserveRecentTurns: true,
    currentEntries: merged.entries,
    reloadedEntries: [
      { id: "ev-u-old", role: "user", turnId: "t-old", content: "旧提问", eventSeq: 1, toolCalls: [], approvals: [], createdAt: "2026-12-20T00:00:00.000Z" },
      { id: "turn-t-old", role: "assistant", turnId: "t-old", content: "旧回答", eventSeq: 2, isStreaming: false, finishReason: "stop", toolCalls: [], approvals: [], createdAt: "2026-12-20T00:00:01.000Z" }
    ]
  });
  assert.deepEqual(laggyReload.entries.map(item => item.id), ["ev-u-old", "turn-t-old", "user-t-done", "turn-t-done"]);
  assert.equal(laggyReload.streamingTurnId, null);
});

test("旧历史晚到期间先完成一轮再开始新流式轮并停止，两轮消息与停止态均按顺序保留", () => {
  const runtimeState = new SessionTurnRuntimeState();
  const snapBefore = runtimeState.snapshot("s1");
  runtimeState.noteTurnActivity("s1", "t1");
  runtimeState.markTurnStarted("s1", "t1");
  runtimeState.markTurnEnded("s1", "t1");
  runtimeState.noteTurnActivity("s1", "t2");
  runtimeState.markTurnStarted("s1", "t2");
  runtimeState.markTurnStopping("s1", "t2");

  const merged = reconcileHistoryWithLiveTurnState({
    sessionId: "s1",
    requestSnapshot: snapBefore,
    runtimeState,
    currentEntries: [
      { id: "user-t1", role: "user", turnId: "t1", content: "提问1", toolCalls: [], approvals: [] },
      { id: "turn-t1", role: "assistant", turnId: "t1", content: "回答1", isStreaming: false, finishReason: "stop", toolCalls: [], approvals: [] },
      { id: "user-t2", role: "user", turnId: "t2", content: "提问2", toolCalls: [], approvals: [] },
      { id: "turn-t2", role: "assistant", turnId: "t2", content: "回答2流式中", isStreaming: true, toolCalls: [], approvals: [] }
    ],
    reloadedEntries: []
  });

  assert.equal(merged.stale, true);
  assert.equal(merged.streamingTurnId, "t2");
  assert.equal(merged.stoppingTurnId, "t2");
  assert.deepEqual(merged.entries.map(item => item.id), ["user-t1", "turn-t1", "user-t2", "turn-t2"]);
  assert.equal(merged.entries[1].isStreaming, false);
  assert.equal(merged.entries[3].isStreaming, true);
});

test("终态优先：发送回执或 turn_started 晚于结束事件时不能把旧轮重新标成运行中", () => {
  const runtimeState = new SessionTurnRuntimeState();
  runtimeState.markTurnEnded("s1", "t-fast");
  assert.equal(runtimeState.markTurnStarted("s1", "t-fast"), false);
  assert.equal(runtimeState.isTurnEnded("s1", "t-fast"), true);
  assert.equal(runtimeState.getActiveTurnId("s1"), null);

  const store = read("../src/stores/workbench.tsx");
  assert.match(store, /if \(!sessionTurnRuntimeRef\.current!\.markTurnStarted\(sid, p\.turnId\)\) return;/u);
  assert.match(store, /const alreadyEnded = turnRuntime\.isTurnEnded\(targetSessionId, res\.turnId\);[\s\S]{0,200}if \(!alreadyEnded && turnRuntime\.markTurnStarted\(targetSessionId, res\.turnId\)\)/u);
  assert.match(store, /if \(alreadyEnded \|\| updated\.some\(\(e\) => e\.turnId === res\.turnId && e\.role === "assistant"\)\)/u);
});
