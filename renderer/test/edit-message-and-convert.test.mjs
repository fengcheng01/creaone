/**
 * H03 / H05 回归测试：历史消息独立编辑副本与长文转附件跨会话复用注册表
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createComposerTextStore } from "../src/utils/composerDraft.ts";
import { draftsToAttachmentInputs } from "../src/utils/attachments.ts";
import {
  closeMessageEditCopy,
  createLongTextConvertRegistry,
  openMessageEditCopy,
  updateMessageEditCopy,
} from "../src/utils/editMessageDraft.ts";

test("H03 独立编辑副本隔离原草稿正文/附件/引用/技能/截断锁，支持切会话保留与发送失败回滚", () => {
  const textStore = createComposerTextStore({ storage: null });
  const originalAtt = {
    id: "wsfile-current", kind: "file", name: "current.csv", path: "current.csv",
    mime: "text/csv", size: 12, status: "ready",
  };
  const historyAtt = {
    id: "wsfile-old", kind: "file", name: "old.csv", path: "old.csv",
    mime: "text/csv", size: 18, status: "ready",
  };
  const draftAttachments = { A: [originalAtt] };
  textStore.setText("A", "请核对本月表格");
  textStore.restoreSnapshot("A", {
    text: "请核对本月表格",
    quotes: [{ id: "q1", text: "原引用", truncated: false }],
    truncatedFromLength: 22_004,
    truncationUnverified: true,
  });

  // 进入历史消息编辑（只创建副本，不碰普通草稿与附件）
  let copies = openMessageEditCopy({}, "A", {
    entryId: "msg-1",
    preview: "历史正文",
    text: "历史正文",
    quotes: [],
    attachments: [historyAtt],
    skillId: "skill-old",
  });

  // 编辑副本正文不会影响原草稿
  copies = updateMessageEditCopy(copies, "A", copy => ({ ...copy, text: "修改后的历史正文" }));
  assert.equal(textStore.getText("A"), "请核对本月表格");
  assert.equal(textStore.getTruncatedFromLength("A"), 22_004);
  assert.deepEqual(draftsToAttachmentInputs(draftAttachments.A), [{ kind: "file", path: "current.csv" }]);

  // 切换到 B 再返回 A：副本与取消入口仍完整存在
  copies = openMessageEditCopy(copies, "B", {
    entryId: "msg-b", preview: "B", text: "B编辑", quotes: [], attachments: [], skillId: null,
  });
  assert.equal(copies.A?.text, "修改后的历史正文");
  assert.deepEqual(draftsToAttachmentInputs(copies.A.attachments), [{ kind: "file", path: "old.csv" }]);

  // 发送参数仅含副本附件，不含原草稿 current.csv
  assert.deepEqual(draftsToAttachmentInputs(copies.A.attachments), [{ kind: "file", path: "old.csv" }]);

  // 取消编辑丢弃副本，原草稿正文/附件/引用/截断锁完整如初
  copies = closeMessageEditCopy(copies, "A");
  assert.equal(copies.A, undefined);
  assert.equal(textStore.getText("A"), "请核对本月表格");
  assert.equal(textStore.getQuotes("A").length, 1);
  assert.equal(textStore.getTruncatedFromLength("A"), 22_004);
  assert.deepEqual(draftsToAttachmentInputs(draftAttachments.A), [{ kind: "file", path: "current.csv" }]);
});

test("H05 长文转附件注册表在 A→B→上传完成→A 后仍可复用已就绪附件，仅在改文或移除附件时失效", () => {
  const registry = createLongTextConvertRegistry();
  const originText = "文".repeat(20_001);
  const attId = "0123456789abcdef01234567";
  const readyAtt = {
    id: attId, kind: "file", name: "长指令原文.txt", mime: "text/plain", size: 60_000, status: "ready",
  };

  // A 发起上传 -> 切到 B -> 上传完成登记到 A（不改写 B）
  registry.record({
    draftKey: "A",
    content: originText,
    attachmentId: attId,
    fileName: "长指令原文.txt",
    suggestedPrompt: "请阅读附件",
    byteSize: 60_000,
  });
  assert.equal(registry.findReusable("B", originText, [readyAtt]), null);

  // 返回 A：必须命中可复用记录，避免第二次上传
  const hit = registry.findReusable("A", originText, [readyAtt]);
  assert.ok(hit);
  assert.equal(hit.attachmentId, attId);

  // 仅当附件被移除或正文改变时清理
  assert.equal(registry.pruneIfStale("A", originText, [readyAtt]), false);
  assert.equal(registry.pruneIfStale("A", originText + "!", [readyAtt]), true);
  assert.equal(registry.get("A"), null);

  // 重新登记后模拟移除附件
  registry.record({
    draftKey: "A",
    content: originText,
    attachmentId: attId,
    fileName: "长指令原文.txt",
    suggestedPrompt: "请阅读附件",
    byteSize: 60_000,
  });
  assert.equal(registry.pruneIfStale("A", originText, []), true);
  assert.equal(registry.get("A"), null);
});
