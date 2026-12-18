import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MAX_MESSAGE_QUOTE_CHARS,
  MESSAGE_QUOTE_FOLLOW_UP_RESERVE,
  appendMessageQuote,
  formatMessageQuote,
} from "../src/utils/messageQuote.ts";
import { MAX_DRAFT_TEXT_LENGTH } from "../src/utils/composerDraft.ts";

test("Agent 回复引用保留多行结构并统一换行", () => {
  const quote = formatMessageQuote("  第一行\r\n\r\n第二行\r\n  ");
  assert.equal(
    quote.text,
    "> 引用 Agent 回复\n>\n> 第一行\n>\n> 第二行",
  );
  assert.equal(quote.truncated, false);
});

test("回复中的 Markdown 标记仍留在同一个引用块中", () => {
  const quote = formatMessageQuote("## 结论\n- 第一项\n> 原有引用\n```ts\nconst ok = true;\n```");
  assert.equal(
    quote.text,
    [
      "> 引用 Agent 回复",
      ">",
      "> ## 结论",
      "> - 第一项",
      "> > 原有引用",
      "> ```ts",
      "> const ok = true;",
      "> ```",
    ].join("\n"),
  );
  assert.equal(formatMessageQuote(" \r\n ").text, "");
});

test("超长回复会截断并提示，且不会拆开 emoji 代理对", () => {
  const selection = "a".repeat(63) + "😀";
  const quote = formatMessageQuote(selection, 64);
  assert.equal(quote.truncated, true);
  assert.match(quote.text, /引用已按长度截断/u);
  assert.equal(quote.text.includes("😀"), false);

  const defaultLimit = formatMessageQuote("x".repeat(MAX_MESSAGE_QUOTE_CHARS + 1));
  assert.equal(defaultLimit.truncated, true);
});

test("引用追加到已有草稿末尾、保留追问空行，空间不足时不修改草稿", () => {
  const existing = "请结合前面的结论继续检查";
  const appended = appendMessageQuote(existing, "这里需要兼容 Java 8");
  assert.equal(appended.inserted, true);
  assert.equal(appended.truncated, false);
  assert.match(appended.text, /^请结合前面的结论继续检查\n\n> 引用 Agent 回复\n>\n> 这里需要兼容 Java 8\n\n$/u);

  const trimmed = appendMessageQuote("", "x".repeat(1_500), 1_200);
  assert.equal(trimmed.inserted, true);
  assert.equal(trimmed.truncated, true);
  assert.ok(trimmed.text.length <= 1_200 - MESSAGE_QUOTE_FOLLOW_UP_RESERVE);
  assert.match(trimmed.text, /引用已按长度截断/u);
  assert.ok(trimmed.text.endsWith("\n\n"));

  const full = "已有内容".repeat(5_000);
  const rejected = appendMessageQuote(full, "这段不应写入");
  assert.equal(rejected.inserted, false);
  assert.equal(rejected.text, full);
});

test("接近草稿上限时仍为追问预留空间，剩余空间不足则不改写草稿", () => {
  const existing = "字".repeat(19_008);
  const appended = appendMessageQuote(existing, "需要修改的说明".repeat(300));
  assert.equal(appended.inserted, true);
  assert.equal(appended.truncated, true);
  assert.ok(appended.text.length <= MAX_DRAFT_TEXT_LENGTH - MESSAGE_QUOTE_FOLLOW_UP_RESERVE);

  const followUp = "怎么改？";
  const withFollowUp = appended.text + followUp;
  assert.ok(withFollowUp.length <= MAX_DRAFT_TEXT_LENGTH);
  assert.ok(withFollowUp.endsWith(followUp));

  const nearlyFull = "x".repeat(MAX_DRAFT_TEXT_LENGTH - MESSAGE_QUOTE_FOLLOW_UP_RESERVE - 80);
  const blocked = appendMessageQuote(nearlyFull, "这段引用不应插入");
  assert.equal(blocked.inserted, false);
  assert.equal(blocked.text, nearlyFull);
});

test("多行短句按格式化后的长度保留最长可行前缀，不因首行溢出而整体拒绝", () => {
  const existing = "字".repeat(19_008);
  const selection = Array.from({ length: 500 }, (_, index) => String.fromCharCode(65 + (index % 26))).join("\n");
  const appended = appendMessageQuote(existing, selection);
  assert.equal(appended.inserted, true);
  assert.equal(appended.truncated, true);
  assert.ok(appended.text.length <= MAX_DRAFT_TEXT_LENGTH - MESSAGE_QUOTE_FOLLOW_UP_RESERVE);
  assert.match(appended.text, /> [A-Z]\n> [A-Z]/u);
  assert.match(appended.text, /引用已按长度截断/u);
  const quotedBody = appended.text.split("> 引用 Agent 回复\n>\n")[1]?.split("\n>\n> _（引用已按长度截断）_")[0] ?? "";
  const rows = quotedBody.split("\n");
  assert.ok(rows.length > 100, `应保留大量完整短行，实际 ${rows.length}`);
  assert.ok(rows.every(row => /^> [A-Z]$/u.test(row)), "截断应停在完整行边界");
});

test("回复正文已接入选区右键菜单并写回当前会话草稿", () => {
  const markdown = readFileSync(new URL("../src/components/MarkdownRenderer.tsx", import.meta.url), "utf8");
  const chat = readFileSync(new URL("../src/components/ChatStage.tsx", import.meta.url), "utf8");
  assert.match(markdown, /onContextMenu=\{event =>/u);
  assert.match(markdown, /body\.current\.contains\(range\.startContainer\)/u);
  assert.match(markdown, /range\.cloneContents\(\)/u);
  assert.match(markdown, /quoteIgnoredSelector = "\.answer-outline, \.md-code-head"/u);
  assert.match(markdown, /role="menu"[\s\S]*aria-label="引用到对话"/u);
  assert.match(markdown, /event\.key === "Escape"[\s\S]*close\(true\)/u);
  assert.match(chat, /appendMessageQuote\(composerTextStore\.getText\(key\), selectedText\)/u);
  assert.match(chat, /textarea\.setSelectionRange\(result\.text\.length, result\.text\.length\)/u);
  assert.match(chat, /onQuoteReply=\{quoteReplyToComposer\}/u);
});
