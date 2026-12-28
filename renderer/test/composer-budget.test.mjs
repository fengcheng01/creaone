/**
 * 输入框长文本预算与安全 Unicode 切片单元测试（R04）
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_COMPOSER_SEND_LENGTH,
  buildLongTextAttachmentConversion,
  evaluateComposerBudget,
  safeUnicodeSlice,
} from "../src/utils/composerBudget.ts";

test("R04 评估 19999 / 20000 / 20001 及跨边界 emoji，绝不切坏代理对", () => {
  const at19999 = "A".repeat(MAX_COMPOSER_SEND_LENGTH - 1);
  assert.equal(evaluateComposerBudget(at19999).overLimit, false);

  const at20000 = "A".repeat(MAX_COMPOSER_SEND_LENGTH);
  assert.equal(evaluateComposerBudget(at20000).overLimit, false);

  const at20001 = "A".repeat(MAX_COMPOSER_SEND_LENGTH + 1);
  const status20001 = evaluateComposerBudget(at20001);
  assert.equal(status20001.overLimit, true);
  assert.equal(status20001.sendBlocked, true);
  assert.equal(status20001.overflow, 1);
  assert.equal(status20001.memoryOnly, false, "200,000 以内超发送限额仍完整持久化，避免重启丢失尾部指令");

  const at200001 = "A".repeat(200_001);
  const status200001 = evaluateComposerBudget(at200001);
  assert.equal(status200001.overLimit, true);
  assert.equal(status200001.memoryOnly, true, "超过 200,000 才标为仅内存");

  // F03 截断恢复锁定：即使当前正文低于发送上限，只要存在 truncatedFromLength 也必须阻断发送。
  const truncatedStatus = evaluateComposerBudget("已截断正文", [], MAX_COMPOSER_SEND_LENGTH, 200_004);
  assert.equal(truncatedStatus.overLimit, false);
  assert.equal(truncatedStatus.truncatedRecovery, true);
  assert.equal(truncatedStatus.missingChars, 200_004 - 5);
  assert.equal(truncatedStatus.sendBlocked, true);

  // 跨边界 emoji：切片后必须保持 well-formed Unicode
  const withEmoji = "A".repeat(MAX_COMPOSER_SEND_LENGTH - 1) + "📎请只输出摘要";
  const emojiStatus = evaluateComposerBudget(withEmoji);
  assert.equal(emojiStatus.overLimit, true);
  assert.equal(emojiStatus.overflow, 7);
  const sliced = safeUnicodeSlice(withEmoji, MAX_COMPOSER_SEND_LENGTH);
  assert.equal(sliced.isWellFormed(), true);
  assert.equal(sliced.length, MAX_COMPOSER_SEND_LENGTH - 1);

  // 正文未超但加上多条引用超限时同样拦截（单条引用上限 8,000，三条即可超出 20,000）
  const quoteOver = evaluateComposerBudget(
    "请总结这段内容",
    [
      { text: "B".repeat(8_000), truncated: false },
      { text: "C".repeat(8_000), truncated: false },
      { text: "D".repeat(8_000), truncated: false },
    ],
  );
  assert.equal(quoteOver.overLimit, true);
  assert.ok(quoteOver.overflow > 0);
});

test("R04 转附件草案完整保留原文并提取末尾简短指令", () => {
  const original = "A".repeat(MAX_COMPOSER_SEND_LENGTH) + "\n📎请只输出摘要";
  const plan = buildLongTextAttachmentConversion(original, new Date("2026-12-27T10:20:30Z"));
  assert.equal(plan.content, original);
  assert.equal(plan.suggestedPrompt, "📎请只输出摘要");
  assert.match(plan.fileName, /^长指令原文-.*\.txt$/u);
  assert.ok(plan.byteSize > original.length);
});
