import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  reconcileCachedTimeline,
  SessionLoadEpoch,
  SessionMessageCache
} from "../src/utils/sessionMessages.ts";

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
  assert.match(chat, /const handleSubmit = \(\) => \{\s*if \(runtimeStatus !== "online" \|\| sessionInteractionBlocked\) return;/);
  assert.match(chat, /disabled=\{[\s\S]*sessionInteractionBlocked/);
  assert.match(store, /const approvalsTask = syncPendingApprovals\(sessionId\);/);
});

test("消息快照只在审批列表已确认时收敛历史卡片，加载中不把未知当成空列表", () => {
  const store = read("../src/stores/workbench.tsx");
  assert.match(
    store,
    /approvalLoadStateRef\.current === "ready"\s*\? reconcileChatEntriesWithActiveApprovals\(preserved, pendingApprovalsRef\.current\)\s*: preserved/u
  );
  assert.match(
    store,
    /setPendingApprovals\(next\);\s*setApprovalLoadState\("ready"\);\s*setResolvingApprovalIds/u
  );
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
  assert.match(store, /const approvalsReady = approvals\?\.status === "fulfilled" && Boolean\(approvals\.value\);/u);
  assert.match(store, /if \(!approvalsReady\) scheduleApprovalResync\(sessionId\);/u);
  // 重试有界且失败后收敛为 error，保留手动入口。
  assert.match(store, /const APPROVAL_RESYNC_DELAYS = \[500, 1000, 2000\] as const;/u);
  // 切换会话和重置都会取消待执行的重试。
  assert.match(store, /const switchActiveSessionId = useCallback\(\(nextId: string \| null\) => \{\s*clearApprovalResync\(\);/u);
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
