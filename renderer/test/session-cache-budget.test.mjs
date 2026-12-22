import assert from "node:assert/strict";
import test from "node:test";
import { SessionMessageCache } from "../src/utils/sessionMessages.ts";

function makeEntry(id, seq, chars) {
  return {
    id,
    role: "assistant",
    content: "x".repeat(chars),
    toolCalls: [],
    approvals: [],
    eventSeq: seq
  };
}

test("SessionMessageCache 按总字节预算 LRU 淘汰旧会话，并对超大单会话裁剪旧历史页保留 before 游标", () => {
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

  // 单个会话带 3 个大历史页：超预算时裁剪最旧页并更新 before 游标以便向上翻页
  cache.set("big", {
    liveEntries: [makeEntry("live", 40, 1500)],
    history: {
      before: null,
      pages: [
        [makeEntry("old-1", 10, 2000)],
        [makeEntry("old-2", 20, 2000)],
        [makeEntry("old-3", 30, 2000)]
      ]
    }
  });
  const big = cache.get("big");
  assert.ok(big);
  assert.ok(big.history.pages.length < 3, "超预算单会话应裁剪部分旧历史页");
  assert.notEqual(big.history.before, null, "裁剪后必须保留可向上翻页的 before 游标");
  assert.ok(cache.stats().totalBytes <= 10_240);
});
