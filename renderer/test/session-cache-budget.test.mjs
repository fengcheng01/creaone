import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store } from "../../src/storage/db.ts";
import { projectEventsToChatEntries } from "../src/utils/harness.ts";
import { SessionMessageCache } from "../src/utils/sessionMessages.ts";

function makeEntry(id, seq, chars, role = "assistant") {
  return {
    id,
    role,
    ...(role === "user" ? { type: "user_message" } : {}),
    content: "x".repeat(chars),
    toolCalls: [],
    approvals: [],
    eventSeq: seq
  };
}

test("SessionMessageCache 按总字节预算 LRU 淘汰旧会话，并对超大单会话裁剪旧历史页保留有效 before 游标", () => {
  // 允许最多 12 个会话，但总字节预算 10 KiB
  const cache = new SessionMessageCache(12, 10_240);

  // 每条 ~4 KiB（2000 个 UTF-16 字符），放入 4 个会话后应只保留最新的 2 个
  for (let i = 1; i <= 4; i++) {
    cache.set(`s${i}`, {
      liveEntries: [makeEntry(`m${i}`, i * 10, 2000)],
      history: { before: null, pages: [] }
    });
  }
  assert.equal(cache.get("s1"), undefined);
  assert.equal(cache.get("s2"), undefined);
  assert.ok(cache.get("s3"));
  assert.ok(cache.get("s4"));
  assert.ok(cache.stats().totalBytes <= 10_240);

  // 单个会话带 3 个含 user+assistant 的大历史页：超预算时裁剪最旧页并更新 before 为最早保留的 user_message seq
  cache.set("big", {
    liveEntries: [makeEntry("u-4", 39, 100, "user"), makeEntry("live", 40, 1400)],
    history: {
      before: 9,
      pages: [
        [makeEntry("u-1", 9, 100, "user"), makeEntry("old-1", 10, 1900)],
        [makeEntry("u-2", 19, 100, "user"), makeEntry("old-2", 20, 1900)],
        [makeEntry("u-3", 29, 100, "user"), makeEntry("old-3", 30, 1900)]
      ]
    }
  });
  const big = cache.get("big");
  assert.ok(big);
  assert.ok(big.history.pages.length < 3, "超预算单会话应裁剪部分旧历史页");
  const retainedUserSeqs = [...big.history.pages.flat(), ...big.liveEntries]
    .filter(e => e.role === "user")
    .map(e => e.eventSeq);
  assert.equal(big.history.before, Math.min(...retainedUserSeqs), "before 必须等于最早保留的有效 user_message seq");
  assert.ok(big.history.before > 9, "裁剪后 before 应前移而不是停留在旧游标");
  assert.ok(cache.stats().totalBytes <= 10_240);

  // 剩余页没有任何有效 user_message 时不得伪造非法游标丢弃旧页
  cache.set("no-user-cursor", {
    liveEntries: [makeEntry("live-only", 200, 1500)],
    history: {
      before: 10,
      pages: [
        [makeEntry("orphan-1", 11, 2000)],
        [makeEntry("orphan-2", 12, 2000)]
      ]
    }
  });
  const noUser = cache.get("no-user-cursor");
  assert.ok(noUser);
  assert.equal(noUser.history.before, 10);
  assert.equal(noUser.history.pages.length, 2);
});

test("100 轮真实 Store 向上翻页触发缓存裁剪后，沿新 before 游标翻页连续不重不漏", () => {
  const home = mkdtempSync(join(tmpdir(), "creaone-cache-100-"));
  const store = new Store(home);
  try {
    const ws = store.createWorkspace({ name: "cache-100", kind: "personal" });
    const session = store.createSession({ workspaceId: ws.id, title: "100-turns" });
    const bodyPad = "甲".repeat(320);
    for (let i = 1; i <= 100; i++) {
      const turnId = `turn-${String(i).padStart(3, "0")}`;
      store.append(session.id, "user", "user_message", { turnId, content: `用户第${i}轮 ${bodyPad}` });
      store.append(session.id, "system", "turn_started", { turnId, scene: "general", modelId: "m1", harnessId: "creaone-native" });
      store.append(session.id, "assistant", "assistant_message", { turnId, content: `助手第${i}轮 ${bodyPad}` });
      store.append(session.id, "system", "turn_completed", { turnId, finishReason: "stop" });
    }

    // 拉取最新 3 页（每页 24 轮：77..100, 53..76, 29..52）
    const pNewest = store.historyPage(session.id, undefined, true);
    const eNewest = projectEventsToChatEntries(pNewest.events);
    const pMid = store.historyPage(session.id, pNewest.before, true);
    const eMid = projectEventsToChatEntries(pMid.events);
    const pOlder = store.historyPage(session.id, pMid.before, true);
    const eOlder = projectEventsToChatEntries(pOlder.events);

    const originalBefore = pOlder.before;
    assert.ok(typeof originalBefore === "number");

    // 设置窄预算迫使 cache 裁剪最旧的 pOlder，但保留 pMid 和 pNewest
    const cache = new SessionMessageCache(4, 90_000);
    cache.set(session.id, {
      liveEntries: eNewest,
      history: {
        before: originalBefore,
        pages: [eOlder, eMid]
      }
    });
    const trimmed = cache.get(session.id);
    assert.ok(trimmed);
    assert.ok(trimmed.history.pages.length < 2, "应裁剪至少一页旧历史");
    assert.ok(trimmed.history.before !== null && trimmed.history.before > originalBefore, "裁剪后 before 应严格前移");

    // 沿裁剪后的 before 继续向上翻页直到耗尽，并与缓存内保留条目合并
    const refetchedPages = [];
    let cursor = trimmed.history.before;
    while (cursor !== null) {
      const page = store.historyPage(session.id, cursor, true);
      refetchedPages.unshift(projectEventsToChatEntries(page.events));
      cursor = page.before;
    }
    const allEntries = [...refetchedPages.flat(), ...trimmed.history.pages.flat(), ...trimmed.liveEntries];
    const userTurnNums = allEntries
      .filter(e => e.role === "user")
      .map(e => Number(/用户第(\d+)轮/u.exec(e.content)?.[1]));
    const asstTurnNums = allEntries
      .filter(e => e.role === "assistant")
      .map(e => Number(/助手第(\d+)轮/u.exec(e.content)?.[1]));
    const expected = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.deepEqual(userTurnNums, expected, "100 轮用户消息必须逐页连续、不重不漏");
    assert.deepEqual(asstTurnNums, expected, "100 轮助手消息必须逐页连续、不重不漏");
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("延后加载活动轮次的遗留未解决审批必须收敛且保留 deferredActivity", () => {
  const turnId = "turn-deferred-approval";
  const events = [
    {
      id: "e1", sessionId: "s1", seq: 1, role: "user", type: "user_message",
      createdAt: "2026-12-22T00:00:01.000Z", payload: { turnId, content: "执行任务" }
    },
    {
      id: "e2", sessionId: "s1", seq: 2, role: "system", type: "approval_required",
      createdAt: "2026-12-22T00:00:02.000Z",
      payload: {
        sessionId: "s1", turnId, approvalId: "appr-zombie", callId: "c1",
        toolName: "run_shell", riskLevel: "L3", commandOrPath: "echo test",
        title: "允许执行终端命令？", detail: "测试"
      }
    },
    {
      id: "e3", sessionId: "s1", seq: 3, role: "assistant", type: "assistant_message",
      createdAt: "2026-12-22T00:00:03.000Z", payload: { turnId, content: "已完成" }
    },
    {
      id: "e4", sessionId: "s1", seq: 4, role: "system", type: "turn_completed",
      createdAt: "2026-12-22T00:00:04.000Z", payload: { turnId, finishReason: "stop" }
    }
  ];
  const entries = projectEventsToChatEntries(events, undefined, {
    [turnId]: { totalSteps: 120, failedSteps: 2, totalEvents: 245 }
  });
  const assistant = entries.find(e => e.role === "assistant" && e.turnId === turnId);
  assert.ok(assistant);
  assert.equal(assistant.approvals.length, 1);
  assert.notEqual(assistant.approvals[0].status, "pending", "已完成长轮次的遗留审批不得保持 pending");
  assert.deepEqual(assistant.deferredActivity, {
    turnId, totalSteps: 120, failedSteps: 2, totalEvents: 245
  });
});
