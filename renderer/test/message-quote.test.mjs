import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MAX_MESSAGE_QUOTE_CHARS,
  MESSAGE_QUOTE_FOLLOW_UP_RESERVE,
  appendMessageQuote,
  composeMessageWithQuotes,
  fitComposerReplyQuote,
  formatMessageQuote,
  parseMessageQuoteBlocks,
} from "../src/utils/messageQuote.ts";
import {
  MAX_COMPOSER_REPLY_QUOTES as DRAFT_MAX_COMPOSER_REPLY_QUOTES,
  MAX_DRAFT_TEXT_LENGTH
} from "../src/utils/composerDraft.ts";

test("Agent 回复引用保留多行结构并统一换行", () => {
  const quote = formatMessageQuote("  第一行\r\n\r\n第二行\r\n  ");
  assert.equal(
    quote.text,
    "> 引用 Agent 回复\n> <!-- creaone-quote:v1 -->\n>\n> 第一行\n>\n> 第二行",
  );
  assert.equal(quote.truncated, false);
});

test("回复中的 Markdown 标记仍留在同一个引用块中", () => {
  const quote = formatMessageQuote("## 结论\n- 第一项\n> 原有引用\n```ts\nconst ok = true;\n```");
  assert.equal(
    quote.text,
    [
      "> 引用 Agent 回复",
      "> <!-- creaone-quote:v1 -->",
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
  assert.match(appended.text, /^请结合前面的结论继续检查\n\n> 引用 Agent 回复\n> <!-- creaone-quote:v1 -->\n>\n> 这里需要兼容 Java 8\n\n$/u);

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
  const quotedBody = appended.text.split(
    "> 引用 Agent 回复\n> <!-- creaone-quote:v1 -->\n> <!-- creaone-quote:truncated:v1 引用已按长度截断 -->\n>\n",
  )[1]?.split("\n\n")[0] ?? "";
  const rows = quotedBody.split("\n");
  assert.ok(rows.length > 80, `应保留大量完整短行，实际 ${rows.length}`);
  assert.ok(rows.every(row => /^> [A-Z]$/u.test(row)), "截断应停在完整行边界");
});

test("结构化引用可组合多个摘录并保持正文和截断标记，解析后内容不变", () => {
  const quotes = [
    { id: "q1", text: "第一段\n\n含 > 引用", truncated: false },
    { id: "q2", text: "第二段".repeat(20), truncated: true },
  ];
  const content = composeMessageWithQuotes("  请按这个方向继续修改  ", quotes);
  assert.equal(
    content,
    [
      "> 引用 Agent 回复",
      "> <!-- creaone-quote:v1 -->",
      ">",
      "> 第一段",
      ">",
      "> 含 > 引用",
      "",
      "> 引用 Agent 回复",
      "> <!-- creaone-quote:v1 -->",
      "> <!-- creaone-quote:truncated:v1 引用已按长度截断 -->",
      ">",
      `> ${"第二段".repeat(20)}`,
      "",
      "请按这个方向继续修改",
    ].join("\n"),
  );

  const parsed = parseMessageQuoteBlocks(content);
  assert.deepEqual(parsed.quotes, [
    { text: "第一段\n\n含 > 引用", truncated: false },
    { text: "第二段".repeat(20), truncated: true },
  ]);
  assert.equal(parsed.body, "请按这个方向继续修改");
});

test("旧存档引用保留字面截断提示和反斜杠，重新编辑不会改写原文", () => {
  const archived = [
    "> 引用 Agent 回复",
    ">",
    "> 第一段",
    "> \\_（引用已按长度截断）_",
  ].join("\n");
  const parsed = parseMessageQuoteBlocks(archived);
  assert.deepEqual(parsed.quotes, [{
    text: "第一段\n\\_（引用已按长度截断）_",
    truncated: false,
  }]);
  const resent = composeMessageWithQuotes(parsed.body, parsed.quotes);
  assert.deepEqual(parseMessageQuoteBlocks(resent), parsed);
});

test("引用刚好完整放得下时不截断，差一个字符才进入截断分支", () => {
  const selection = "a".repeat(500);
  const fullQuoteLength = composeMessageWithQuotes("", [{
    text: selection,
    truncated: false,
  }]).length;
  const exactBodyLength =
    MAX_DRAFT_TEXT_LENGTH - MESSAGE_QUOTE_FOLLOW_UP_RESERVE - fullQuoteLength - 2;
  const exact = fitComposerReplyQuote("字".repeat(exactBodyLength), [], selection);
  assert.equal(exact.inserted, true);
  assert.equal(exact.truncated, false);
  assert.equal(exact.text, selection);
  assert.equal(
    composeMessageWithQuotes("字".repeat(exactBodyLength), [{
      text: exact.text,
      truncated: exact.truncated,
    }]).length,
    MAX_DRAFT_TEXT_LENGTH - MESSAGE_QUOTE_FOLLOW_UP_RESERVE,
  );

  const oneShort = fitComposerReplyQuote("字".repeat(exactBodyLength + 1), [], selection);
  assert.equal(oneShort.inserted, true);
  assert.equal(oneShort.truncated, true);
  assert.ok(oneShort.text.length < selection.length);

  const emoji = fitComposerReplyQuote("字".repeat(exactBodyLength), [], "a".repeat(498) + "😀😀");
  assert.equal(emoji.inserted, true);
  assert.equal(emoji.truncated, true);
  assert.equal(/[\uD800-\uDFFF]$/u.test(emoji.text), false);
});

test("原文明写截断提示时仍保留，编辑重发不会改变正文和截断状态", () => {
  const original = "第一段\n_（引用已按长度截断）_";
  const content = composeMessageWithQuotes("请看这里", [{
    text: original,
    truncated: false,
  }]);
  const parsed = parseMessageQuoteBlocks(content);
  assert.deepEqual(parsed.quotes, [{ text: original, truncated: false }]);
  assert.equal(parsed.body, "请看这里");

  const resent = composeMessageWithQuotes(parsed.body, parsed.quotes);
  assert.deepEqual(parseMessageQuoteBlocks(resent), parsed);

  const blankBeforeMarker = "第一段\n\n_（引用已按长度截断）_";
  const blankContent = composeMessageWithQuotes("", [{
    text: blankBeforeMarker,
    truncated: false,
  }]);
  const blankParsed = parseMessageQuoteBlocks(blankContent);
  assert.deepEqual(blankParsed.quotes, [{
    text: blankBeforeMarker,
    truncated: false,
  }]);
  assert.deepEqual(
    parseMessageQuoteBlocks(composeMessageWithQuotes(blankParsed.body, blankParsed.quotes)),
    blankParsed,
  );

  const metadataLike = "<!-- creaone-quote:truncated:v1 引用已按长度截断 -->";
  const escaped = composeMessageWithQuotes("", [{
    text: metadataLike,
    truncated: false,
  }]);
  assert.deepEqual(parseMessageQuoteBlocks(escaped).quotes, [{
    text: metadataLike,
    truncated: false,
  }]);
});

test("普通消息不改变正文，单独引用也可生成有效消息", () => {
  assert.deepEqual(parseMessageQuoteBlocks("普通用户消息\n> 普通引用"), {
    quotes: [],
    body: "普通用户消息\n> 普通引用",
  });
  const quoteOnly = composeMessageWithQuotes("", [
    { id: "q1", text: "只需要引用这段", truncated: false },
  ]);
  assert.deepEqual(parseMessageQuoteBlocks(quoteOnly), {
    quotes: [{ text: "只需要引用这段", truncated: false }],
    body: "",
  });
});

test("引用后的正文首行与引用标题同名时完整保留，编辑重发不丢行", () => {
  const content = [
    "> 引用 Agent 回复",
    "> <!-- creaone-quote:v1 -->",
    ">",
    "> a",
    "",
    "> 引用 Agent 回复",
    "我的问题",
  ].join("\n");
  const parsed = parseMessageQuoteBlocks(content);
  assert.deepEqual(parsed.quotes, [{ text: "a", truncated: false }]);
  assert.equal(parsed.body, "> 引用 Agent 回复\n我的问题");
  assert.deepEqual(parseMessageQuoteBlocks(
    composeMessageWithQuotes(parsed.body, parsed.quotes),
  ), parsed);

  const plain = "> 引用 Agent 回复\n这不是引用内容";
  assert.deepEqual(parseMessageQuoteBlocks(plain), {
    quotes: [],
    body: plain,
  });

  const contiguous = composeMessageWithQuotes("追问", [
    { text: "第一段", truncated: false },
    { text: "第二段", truncated: false },
  ]);
  assert.deepEqual(parseMessageQuoteBlocks(contiguous), {
    quotes: [
      { text: "第一段", truncated: false },
      { text: "第二段", truncated: false },
    ],
    body: "追问",
  });
});

test("结构化引用限制数量和总长度，并始终保留追问空间", () => {
  const existing = Array.from({ length: DRAFT_MAX_COMPOSER_REPLY_QUOTES }, (_, index) => ({
    text: `引用 ${index}`,
    truncated: false,
  }));
  assert.equal(
    fitComposerReplyQuote("", existing, "不能再加").reason,
    "quote-limit",
  );

  const fitted = fitComposerReplyQuote("已有追问", [], "很长".repeat(5_000));
  assert.equal(fitted.inserted, true);
  assert.equal(fitted.truncated, true);
  const composed = composeMessageWithQuotes("已有追问", [{
    id: "fit",
    text: fitted.text,
    truncated: fitted.truncated,
  }]);
  assert.ok(composed.length <= MAX_DRAFT_TEXT_LENGTH - MESSAGE_QUOTE_FOLLOW_UP_RESERVE);

  const nearlyFull = "字".repeat(MAX_DRAFT_TEXT_LENGTH - MESSAGE_QUOTE_FOLLOW_UP_RESERVE - 80);
  const rejected = fitComposerReplyQuote(nearlyFull, [], "这段不应插入");
  assert.equal(rejected.inserted, false);
  assert.equal(rejected.reason, "draft-full");
});

test("回复正文以结构化卡片接入选区右键菜单、输入区和已发送消息", () => {
  const markdown = readFileSync(new URL("../src/components/MarkdownRenderer.tsx", import.meta.url), "utf8");
  const chat = readFileSync(new URL("../src/components/ChatStage.tsx", import.meta.url), "utf8");
  const cards = readFileSync(new URL("../src/components/chat/ChatMessageCards.tsx", import.meta.url), "utf8");
  const workbench = readFileSync(new URL("../src/stores/workbench.tsx", import.meta.url), "utf8");
  assert.match(markdown, /onContextMenu=\{event =>/u);
  assert.match(markdown, /body\.current\.contains\(range\.startContainer\)/u);
  assert.match(markdown, /range\.cloneContents\(\)/u);
  assert.match(markdown, /quoteIgnoredSelector = "\.answer-outline, \.md-code-head"/u);
  assert.match(markdown, /role="menu"[\s\S]*aria-label="引用到对话"/u);
  assert.match(markdown, /event\.key === "Escape"[\s\S]*close\(true\)/u);
  assert.match(chat, /const currentQuotes = activeCopy \? activeCopy\.quotes : composerTextStore\.getQuotes\(key\);[\s\S]*fitComposerReplyQuote\(currentText, currentQuotes, selectedText\)/u);
  assert.match(chat, /const newQuote = \{[\s\S]*truncated: fit\.truncated[\s\S]*composerTextStore\.addQuote\(key, newQuote\)/u);
  assert.match(chat, /className="composer-quote-card"/u);
  assert.match(cards, /className="msg-user-quote"/u);
  assert.match(chat, /restoreText: restoredText,\s*restoreQuotes: restoredQuotes/u);
  assert.doesNotMatch(chat, /appendMessageQuote/u);
  assert.doesNotMatch(cards, /appendMessageQuote/u);
  assert.match(chat, /onQuoteReply=\{quoteReplyToComposer\}/u);
  assert.match(workbench, /composerTextStore\.restore\(targetKey,[\s\S]*?quotes: options\.restoreQuotes/u);
});
