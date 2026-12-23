import assert from "node:assert/strict";
import test from "node:test";
import {
  REASONING_CHUNK_CHARS,
  REASONING_TAIL_CHARS,
  reasoningWindow
} from "../src/utils/reasoningWindow.ts";

const source = Array.from({ length: 60_000 }, (_, index) =>
  `第 ${index} 段思考：检查构建产物、定位性能瓶颈并验证完整记录。\n`
).join("").slice(0, 1_201_128);

const text = window => window.chunks.map(chunk => chunk.text).join("");

test("超长思考默认只挂载尾部窗口，并按块返回完整切片", () => {
  const view = reasoningWindow(source, null);
  assert.equal(view.manual, false);
  assert.equal(view.end, source.length);
  assert.ok(view.hiddenBefore > 0);
  assert.equal(text(view), source.slice(view.start));
  assert.ok(view.end - view.start >= REASONING_TAIL_CHARS);
  assert.ok(view.end - view.start < REASONING_TAIL_CHARS + REASONING_CHUNK_CHARS);
  assert.ok(view.chunks.length <= 4);
  assert.ok(view.chunks.every(chunk => chunk.text.length <= REASONING_CHUNK_CHARS));
  assert.equal(view.chunks[0].key, view.start);
});

test("流式追加只改变最后一个分块，既有分块的边界与文本保持稳定", () => {
  const base = source.slice(0, 1_201_128);
  const before = reasoningWindow(base, null);
  const appended = base + "新追加的尾部思考".repeat(30);
  const after = reasoningWindow(appended, null);
  assert.equal(after.start, before.start);
  assert.ok(after.chunks.length >= before.chunks.length);
  for (const chunk of before.chunks.slice(0, -1)) {
    assert.equal(after.chunks.find(item => item.key === chunk.key)?.text, chunk.text);
  }
  assert.ok(after.chunks.at(-1).text.endsWith("新追加的尾部思考".repeat(30)));
  assert.equal(text(after), appended.slice(after.start));
});

test("阅读历史时固定窗口末端，流式追加只累计未读，返回最新后恢复尾部窗口", () => {
  const base = source.slice(0, 1_201_128);
  const tail = reasoningWindow(base, null);
  const pinned = reasoningWindow(base, tail.start, undefined, undefined, tail.end);
  const appended = base + "流式追加但暂不进入历史窗口。".repeat(80_000);
  const stillPinned = reasoningWindow(
    appended,
    tail.start,
    undefined,
    undefined,
    tail.end,
  );

  assert.equal(pinned.end, base.length);
  assert.equal(pinned.unreadChars, 0);
  assert.equal(stillPinned.start, tail.start);
  assert.equal(stillPinned.end, tail.end);
  assert.equal(stillPinned.unreadChars, appended.length - tail.end);
  assert.equal(stillPinned.chunks.length, pinned.chunks.length);
  assert.equal(text(stillPinned), base.slice(tail.start, tail.end));

  const earlier = reasoningWindow(
    appended,
    stillPinned.previousStart,
    undefined,
    undefined,
    stillPinned.end,
  );
  assert.equal(earlier.start, stillPinned.previousStart);
  assert.equal(earlier.end, stillPinned.end);
  assert.equal(text(earlier), base.slice(earlier.start, earlier.end));

  const latest = reasoningWindow(appended, null);
  assert.equal(latest.end, appended.length);
  assert.equal(latest.unreadChars, 0);
  assert.ok(latest.chunks.length <= 4);
  assert.equal(text(latest), appended.slice(latest.start));
});

test("按需向前加载每次只补一块，最终可还原完整记录", () => {
  const tail = reasoningWindow(source, null);
  assert.ok(tail.previousStart !== null && tail.previousStart < tail.start);
  const earlier = reasoningWindow(source, tail.previousStart);
  assert.equal(earlier.start, tail.previousStart);
  assert.equal(earlier.manual, true);
  assert.equal(text(earlier), source.slice(earlier.start));

  let current = earlier;
  let guard = 0;
  while (current.start > 0 && guard++ < 1000) {
    const previous = current.previousStart;
    assert.ok(previous !== null && previous < current.start);
    current = reasoningWindow(source, previous);
    assert.equal(text(current), source.slice(current.start));
  }
  assert.equal(current.start, 0);
  assert.equal(current.previousStart, null);
  assert.equal(text(current), source);
});

test("分块边界和尾部窗口不会切断 UTF-16 代理对", () => {
  const chars = Array(20_000).fill("a");
  const pair = index => {
    chars[index] = "\uD83D";
    chars[index + 1] = "\uDE42";
  };
  for (const index of [4095, 8190, 12_284, 16_382, 11_806]) pair(index);
  const emoji = chars.join("");
  const check = view => {
    for (const chunk of view.chunks) {
      const first = chunk.text.charCodeAt(0);
      const last = chunk.text.charCodeAt(chunk.text.length - 1);
      assert.equal(first >= 0xdc00 && first <= 0xdfff, false, "分块不应从低代理项开始");
      assert.equal(last >= 0xd800 && last <= 0xdbff, false, "分块不应以高代理项结束");
    }
    assert.equal(text(view), emoji.slice(view.start));
  };
  const tail = reasoningWindow(emoji, null);
  check(tail);
  let current = reasoningWindow(emoji, tail.previousStart ?? 0);
  check(current);
  while (current.start > 0) {
    current = reasoningWindow(emoji, current.previousStart);
    check(current);
  }
  assert.equal(text(current), emoji);
});
