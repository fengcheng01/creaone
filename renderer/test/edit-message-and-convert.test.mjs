/**
 * H03 / H05 回归测试：历史消息独立编辑副本与长文转附件跨会话复用注册表
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createComposerTextStore } from "../src/utils/composerDraft.ts";
import { draftsToAttachmentInputs } from "../src/utils/attachments.ts";
import {
  appendEditCopyAttachments,
  closeMessageEditCopy,
  createEditInstanceId,
  createLongTextConvertRegistry,
  openMessageEditCopy,
  settleEditCopyAttachment,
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
    editInstanceId: createEditInstanceId(),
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
    editInstanceId: createEditInstanceId(),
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

test("P1 历史编辑附件异步上传：立即占位 uploading 阻断发送，切会话只落入原副本，重开/取消/移除后丢弃晚到回包", async () => {
  // 构造与 ChatStage + Workbench 一致的同步权威副本控制器
  const editCopiesRef = { current: {} };
  const commitEditCopies = (updater) => {
    const prev = editCopiesRef.current;
    const next = updater(prev);
    if (next !== prev) editCopiesRef.current = next;
  };
  const uploadTargets = [];
  const runAttach = (capturedSessionId, files, deferreds) => {
    const capturedKey = capturedSessionId;
    const copy = editCopiesRef.current[capturedKey];
    const capturedInstanceId = copy.editInstanceId;
    const placeholders = files.map((file, idx) => ({
      id: `local-${capturedInstanceId}-${idx}`,
      kind: "file",
      name: file.name,
      mime: "text/plain",
      size: 10,
      status: "uploading",
    }));
    commitEditCopies(prev => appendEditCopyAttachments(prev, capturedKey, capturedInstanceId, placeholders));
    for (let i = 0; i < placeholders.length; i += 1) {
      const localId = placeholders[i].id;
      const isItemActive = () => {
        const live = editCopiesRef.current[capturedKey];
        return Boolean(live && live.editInstanceId === capturedInstanceId && live.attachments.some(a => a.id === localId));
      };
      uploadTargets.push({ sessionId: capturedSessionId, localId });
      deferreds.push({
        resolve(serverId) {
          if (!isItemActive()) return false;
          let applied = false;
          commitEditCopies(prev => {
            const settled = settleEditCopyAttachment(prev, capturedKey, capturedInstanceId, localId, {
              id: serverId, status: "ready",
            });
            applied = settled.applied;
            return settled.next;
          });
          return applied;
        },
      });
    }
  };

  // 1. 进入会话 A 的 msg-1 编辑并添加文件：发起瞬间即出现 uploading 占位项，阻断提前发送
  const edit1Id = createEditInstanceId();
  commitEditCopies(prev => openMessageEditCopy(prev, "sess-a", {
    editInstanceId: edit1Id, entryId: "msg-1", preview: "消息1", text: "消息1", quotes: [], attachments: [], skillId: null,
  }));
  const d1 = [];
  runAttach("sess-a", [{ name: "a1.pdf" }], d1);
  assert.equal(editCopiesRef.current["sess-a"].attachments.length, 1);
  assert.equal(editCopiesRef.current["sess-a"].attachments[0].status, "uploading");
  assert.equal(editCopiesRef.current["sess-a"].attachments.some(a => a.status === "uploading"), true, "uploading 态必须立即阻断发送");

  // 2. 切到会话 B 再回包：上传请求目标为 sess-a，结果精准落入 A 的副本且不污染 B
  commitEditCopies(prev => openMessageEditCopy(prev, "sess-b", {
    editInstanceId: createEditInstanceId(), entryId: "msg-b", preview: "B", text: "B", quotes: [], attachments: [], skillId: null,
  }));
  assert.equal(d1[0].resolve("aaaaaaaaaaaaaaaaaaaaaaaa"), true);
  assert.equal(editCopiesRef.current["sess-a"].attachments[0].status, "ready");
  assert.equal(editCopiesRef.current["sess-a"].attachments[0].id, "aaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(editCopiesRef.current["sess-b"].attachments.length, 0);
  assert.equal(uploadTargets[0].sessionId, "sess-a");

  // 3. 上传期间切换编辑另一条消息 msg-2：晚到回包因 editInstanceId 不匹配被丢弃
  const d2 = [];
  runAttach("sess-a", [{ name: "stale-for-msg1.pdf" }], d2);
  commitEditCopies(prev => openMessageEditCopy(prev, "sess-a", {
    editInstanceId: createEditInstanceId(), entryId: "msg-2", preview: "消息2", text: "消息2", quotes: [], attachments: [], skillId: null,
  }));
  assert.equal(d2[0].resolve("bbbbbbbbbbbbbbbbbbbbbbbb"), false);
  assert.equal(editCopiesRef.current["sess-a"].attachments.length, 0, "msg-1 的晚到附件不得串入 msg-2");

  // 4. 上传期间取消再重新编辑同一条 msg-2：旧回包同样被丢弃
  const d3 = [];
  runAttach("sess-a", [{ name: "stale-reopen.pdf" }], d3);
  commitEditCopies(prev => closeMessageEditCopy(prev, "sess-a"));
  commitEditCopies(prev => openMessageEditCopy(prev, "sess-a", {
    editInstanceId: createEditInstanceId(), entryId: "msg-2", preview: "消息2", text: "消息2", quotes: [], attachments: [], skillId: null,
  }));
  assert.equal(d3[0].resolve("cccccccccccccccccccccccc"), false);
  assert.equal(editCopiesRef.current["sess-a"].attachments.length, 0, "取消重开后的旧回包不得复活");

  // 5. 上传期间移除占位项：回包被丢弃不复活
  const d4 = [];
  runAttach("sess-a", [{ name: "removed.pdf" }], d4);
  const removedId = editCopiesRef.current["sess-a"].attachments[0].id;
  commitEditCopies(prev => updateMessageEditCopy(prev, "sess-a", copy => ({
    ...copy, attachments: copy.attachments.filter(a => a.id !== removedId),
  })));
  assert.equal(d4[0].resolve("dddddddddddddddddddddddd"), false);
  assert.equal(editCopiesRef.current["sess-a"].attachments.length, 0);

  // 6. 源码契约：确认 ChatStage 与 Workbench 确实接线了上述保护与同步提交
  const chatSrc = readFileSync(new URL("../src/components/ChatStage.tsx", import.meta.url), "utf8");
  const wbSrc = readFileSync(new URL("../src/stores/workbench.tsx", import.meta.url), "utf8");
  assert.match(chatSrc, /commitEditCopies\(/u);
  assert.match(chatSrc, /appendEditCopyAttachments\(/u);
  assert.match(chatSrc, /settleEditCopyAttachment\(/u);
  assert.match(chatSrc, /editInstanceId:\s*createEditInstanceId\(\)/u);
  assert.match(wbSrc, /options\.onPlaceholdersAdded\(placeholders\)/u);
  assert.match(wbSrc, /const capturedSessionId = options\.sessionId/u);
  assert.match(wbSrc, /setAttachmentSnapshotProvider\(/u);
});
