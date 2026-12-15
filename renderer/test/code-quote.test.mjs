import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CODE_QUOTE_CHARS,
  appendCodeQuote,
  displayCodePath,
  formatCodeQuote,
  lineRangeForOffsets,
} from "../src/utils/codeQuote.ts";

test('代码引用使用相对展示路径，并隐藏本机用户目录', () => {
  assert.equal(displayCodePath("src/OrderService.java"), "src/OrderService.java");
  assert.equal(displayCodePath("src\\OrderService.java"), "src/OrderService.java");
  assert.equal(displayCodePath("/Users/alice/project/src/OrderService.java"), "src/OrderService.java");
  assert.equal(displayCodePath("C:\\Users\\alice\\secret\\Main.java"), "Main.java");
});

test('行号按选区真实偏移计算，重复代码行不会定位到前一处', () => {
  const text = "const value = 1;\nconst value = 1;\nconst value = 2;\n";
  const duplicate = text.indexOf("const value = 1;", 1);
  assert.deepEqual(
    lineRangeForOffsets(text, duplicate, duplicate + "const value = 1;\n".length),
    { startLine: 2, endLine: 2 },
  );
  const first = text.indexOf("const value = 1;");
  assert.deepEqual(
    lineRangeForOffsets(text, first, duplicate + "const value = 1;".length),
    { startLine: 1, endLine: 2 },
  );
});

test('代码引用包含行号与安全围栏，可截断超长摘录', () => {
  const selection = {
    path: "/Users/alice/project/src/OrderService.java",
    text: "```java\nline one\nline two\n```",
    startLine: 42,
    endLine: 67,
    language: "java",
  };
  const quote = formatCodeQuote(selection);
  assert.equal(quote.reference, "src/OrderService.java:42–67");
  assert.match(quote.text, /> 引用 `src\/OrderService\.java:42–67`/u);
  assert.match(quote.text, /````java\n/u);
  assert.equal(quote.truncated, false);

  const clipped = formatCodeQuote({ ...selection, text: "x".repeat(MAX_CODE_QUOTE_CHARS + 20) }, 64);
  assert.equal(clipped.truncated, true);
  assert.match(clipped.text, /摘录已按长度截断/u);
});

test('引用追加到草稿末尾且不改写已有内容，空间不足时拒绝插入', () => {
  const selection = {
    path: "OrderService.java",
    text: "return order.total();",
    startLine: 42,
    endLine: 42,
    language: "java",
  };
  const appended = appendCodeQuote("请检查这个返回值", selection);
  assert.equal(appended.inserted, true);
  assert.match(appended.text, /^请检查这个返回值\n\n> 引用 `OrderService\.java:42`/u);
  assert.match(appended.text, /return order\.total\(\);/u);

  const full = "已有内容".repeat(5_000);
  const rejected = appendCodeQuote(full, selection);
  assert.equal(rejected.inserted, false);
  assert.equal(rejected.text, full);
});
