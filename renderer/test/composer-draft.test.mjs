/**
 * 输入框文本与附件草稿序列化、限额校验及外部 Store 生命周期单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPOSER_ATTACHMENTS_STORAGE_KEY,
  COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY,
  COMPOSER_TEXT_STORAGE_KEY,
  MAX_COMPOSER_REPLY_QUOTES,
  MAX_DRAFT_QUOTE_CHARS,
  MAX_DRAFT_SESSIONS,
  MAX_DRAFT_TEXT_LENGTH,
  MAX_PERSIST_DRAFT_TEXT_LENGTH,
  NEW_SESSION_DRAFT_KEY,
  applyUnavailableAttachments,
  createAttachmentCheckTracker,
  createComposerTextStore,
  draftKeyForSession,
  draftsToCheckableAttachmentInputs,
  loadAtomicDraftSnapshot,
  parseAttachmentDrafts,
  parseTextDrafts,
  partitionRestoredAttachments,
  reconcileCheckedAttachments,
  selectRetainedDraftKeys,
  serializeAttachmentDrafts,
  serializeTextDrafts
} from "../src/utils/composerDraft.ts";
import { evaluateComposerBudget } from "../src/utils/composerBudget.ts";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../src/utils/attachments.ts";

function makeMemoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    },
    _data: data
  };
}

test("draftKeyForSession 统一映射空会话与常规会话键", () => {
  assert.equal(draftKeyForSession(null), NEW_SESSION_DRAFT_KEY);
  assert.equal(draftKeyForSession(undefined), NEW_SESSION_DRAFT_KEY);
  assert.equal(draftKeyForSession(""), NEW_SESSION_DRAFT_KEY);
  assert.equal(draftKeyForSession("   "), NEW_SESSION_DRAFT_KEY);
  assert.equal(draftKeyForSession("sess-alpha"), "sess-alpha");
});

test("serializeTextDrafts / parseTextDrafts 容错解析、截断超长文本并按时间保留最多 30 个会话", () => {
  assert.deepEqual(parseTextDrafts(null), {});
  assert.deepEqual(parseTextDrafts(""), {});
  assert.deepEqual(parseTextDrafts("{broken json"), {});
  assert.deepEqual(parseTextDrafts("[]"), {});
  assert.deepEqual(parseTextDrafts("123"), {});

  // F03：超发送限额但未超过 MAX_PERSIST_DRAFT_TEXT_LENGTH 时完整持久化，超过才裁切并记录 truncatedFromLength
  const overSend = "A".repeat(MAX_DRAFT_TEXT_LENGTH + 500);
  const serializedOverSend = serializeTextDrafts({ "sess-1": { text: overSend, updatedAt: 1000 } });
  const parsedOverSend = parseTextDrafts(serializedOverSend);
  assert.equal(parsedOverSend["sess-1"].text.length, MAX_DRAFT_TEXT_LENGTH + 500);
  assert.equal(parsedOverSend["sess-1"].truncatedFromLength, undefined);

  const overPersist = "A".repeat(MAX_PERSIST_DRAFT_TEXT_LENGTH + 500);
  const serializedLong = serializeTextDrafts({
    "sess-1": { text: overPersist, updatedAt: 1000 },
    "sess-empty": { text: "", updatedAt: 2000 }
  });
  const parsedLong = parseTextDrafts(serializedLong);
  assert.equal(parsedLong["sess-1"].text.length, MAX_PERSIST_DRAFT_TEXT_LENGTH);
  assert.equal(parsedLong["sess-1"].truncatedFromLength, overPersist.length);
  assert.equal("sess-empty" in parsedLong, false);

  // 超过 MAX_DRAFT_SESSIONS 时保留最近更新的 30 条
  const many = {};
  for (let i = 0; i < MAX_DRAFT_SESSIONS + 10; i += 1) {
    many[`sess-${i}`] = { text: `msg-${i}`, updatedAt: i + 1 };
  }
  const parsedMany = parseTextDrafts(serializeTextDrafts(many));
  const keys = Object.keys(parsedMany);
  assert.equal(keys.length, MAX_DRAFT_SESSIONS);
  assert.equal(parsedMany[`sess-${MAX_DRAFT_SESSIONS + 9}`].text, `msg-${MAX_DRAFT_SESSIONS + 9}`);
  assert.equal("sess-0" in parsedMany, false);
});

test("旧草稿无需迁移即可读取，引用卡片可单独持久化并限制数量和长度", () => {
  const legacy = parseTextDrafts(JSON.stringify({
    legacy: { text: "旧版正文", updatedAt: 10 }
  }));
  assert.equal(legacy.legacy.text, "旧版正文");
  assert.equal(legacy.legacy.quotes, undefined);

  const overlong = "引用😀".repeat(MAX_DRAFT_QUOTE_CHARS);
  const drafts = {
    quoted: {
      text: "",
      updatedAt: 20,
      quotes: [
        { id: "same", text: "第一段\r\n第二行", truncated: false },
        { id: "same", text: "重复 ID 应丢弃", truncated: false },
        { id: "long", text: overlong, truncated: false },
        ...Array.from({ length: MAX_COMPOSER_REPLY_QUOTES + 2 }, (_, index) => ({
          id: `extra-${index}`,
          text: `补充 ${index}`,
          truncated: false
        }))
      ]
    }
  };
  const parsed = parseTextDrafts(serializeTextDrafts(drafts));
  assert.equal(parsed.quoted.text, "");
  assert.equal(parsed.quoted.quotes.length, MAX_COMPOSER_REPLY_QUOTES);
  assert.deepEqual(parsed.quoted.quotes[0], {
    id: "same",
    text: "第一段\n第二行",
    truncated: false
  });
  assert.equal(parsed.quoted.quotes[1].id, "long");
  assert.equal(parsed.quoted.quotes[1].text.length <= MAX_DRAFT_QUOTE_CHARS, true);
  assert.equal(parsed.quoted.quotes[1].truncated, true);
});

test("serializeAttachmentDrafts / parseAttachmentDrafts 仅持久化 ready 元数据并剔除 previewUrl 与非就绪项", () => {
  assert.deepEqual(parseAttachmentDrafts(null), {});
  assert.deepEqual(parseAttachmentDrafts("{invalid"), {});

  const serverImgId = "0123456789abcdef01234567";
  const serverFileId = "fedcba9876543210fedcba98";
  const serialized = serializeAttachmentDrafts({
    "sess-a": [
      {
        id: serverImgId,
        kind: "image",
        name: "shot.png",
        mime: "image/png",
        size: 4096,
        width: 800,
        height: 600,
        previewUrl: "blob:http://localhost/dead-after-restart",
        status: "ready"
      },
      {
        id: "wsfile-1",
        kind: "file",
        name: "src/app.ts",
        path: "src/app.ts",
        mime: "text/typescript",
        size: 512,
        status: "ready"
      },
      {
        id: serverFileId,
        kind: "file",
        name: "doc.pdf",
        mime: "application/pdf",
        size: 1024,
        status: "ready"
      },
      {
        id: "img-temp-uploading",
        kind: "image",
        name: "uploading.png",
        mime: "image/png",
        size: 123,
        previewUrl: "blob:uploading",
        status: "uploading"
      },
      {
        id: "img-temp-failed",
        kind: "image",
        name: "failed.png",
        mime: "image/png",
        size: 123,
        status: "failed",
        error: "network error"
      },
      {
        id: "local-image-without-server-id",
        kind: "image",
        name: "local.png",
        mime: "image/png",
        size: 123,
        status: "ready"
      }
    ]
  });

  // 确认序列化结果中不含 blob: 或 previewUrl
  assert.equal(serialized.includes("blob:"), false);
  assert.equal(serialized.includes("previewUrl"), false);

  const restored = parseAttachmentDrafts(serialized);
  assert.equal(restored["sess-a"].length, 3);
  assert.deepEqual(restored["sess-a"][0], {
    id: serverImgId,
    kind: "image",
    name: "shot.png",
    mime: "image/png",
    size: 4096,
    width: 800,
    height: 600,
    status: "ready"
  });
  assert.equal(restored["sess-a"][0].previewUrl, undefined);
  assert.equal(restored["sess-a"][1].path, "src/app.ts");
  assert.equal(restored["sess-a"][2].id, serverFileId);

  // 单会话附件上限截断（MAX_ATTACHMENTS_PER_MESSAGE）
  const overflowList = Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 5 }, (_, idx) => ({
    id: `wsfile-${idx}`,
    kind: "file",
    name: `f${idx}.ts`,
    path: `src/f${idx}.ts`,
    mime: "text/plain",
    size: 10,
    status: "ready"
  }));
  const capped = parseAttachmentDrafts(serializeAttachmentDrafts({ "sess-b": overflowList }));
  assert.equal(capped["sess-b"].length, MAX_ATTACHMENTS_PER_MESSAGE);
});

test("createComposerTextStore 支持按会话隔离订阅、迁移、清理、裁剪与存储异常静默降级", () => {
  const storage = makeMemoryStorage();
  const store = createComposerTextStore({ storage, debounceMs: 50 });

  let notifyA = 0;
  let notifyB = 0;
  const unsubA = store.subscribe("sess-a", () => {
    notifyA += 1;
  });
  const unsubB = store.subscribe("sess-b", () => {
    notifyB += 1;
  });

  store.setText("sess-a", "草稿 AAA");
  assert.equal(store.getText("sess-a"), "草稿 AAA");
  assert.equal(store.getText("sess-b"), "");
  assert.equal(notifyA, 1);
  assert.equal(notifyB, 0);

  // 新建会话迁移 __new__ -> sess-new
  store.setText(NEW_SESSION_DRAFT_KEY, "新建会话前的输入");
  assert.equal(store.move(NEW_SESSION_DRAFT_KEY, "sess-new"), "sess-new");
  assert.equal(store.getText(NEW_SESSION_DRAFT_KEY), "");
  assert.equal(store.getText("sess-new"), "新建会话前的输入");

  // flush 立即落盘后，新建 store 实例可从存储恢复（模拟应用重启/组件卸载重建）
  store.flush();
  assert.ok(storage.getItem(COMPOSER_TEXT_STORAGE_KEY));

  const rehydrated = createComposerTextStore({ storage, debounceMs: 50 });
  assert.equal(rehydrated.getText("sess-a"), "草稿 AAA");
  assert.equal(rehydrated.getText("sess-new"), "新建会话前的输入");

  // prune 保留有效会话与 __new__，移除已删除会话
  rehydrated.setText(NEW_SESSION_DRAFT_KEY, "保留新草稿");
  rehydrated.prune(new Set(["sess-new"]));
  assert.equal(rehydrated.getText("sess-a"), "");
  assert.equal(rehydrated.getText("sess-new"), "新建会话前的输入");
  assert.equal(rehydrated.getText(NEW_SESSION_DRAFT_KEY), "保留新草稿");

  // clearAll 清空内存与存储
  rehydrated.clearAll();
  assert.equal(rehydrated.getText("sess-new"), "");
  assert.equal(storage.getItem(COMPOSER_TEXT_STORAGE_KEY), null);

  unsubA();
  unsubB();

  // 存储写入抛出配额异常时静默降级，不影响内存读写
  const brokenStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem() {
      throw new Error("QuotaExceededError");
    }
  };
  const safeStore = createComposerTextStore({ storage: brokenStorage, debounceMs: 10 });
  safeStore.setText("sess-x", "不受存储异常影响");
  safeStore.flush();
  assert.equal(safeStore.getText("sess-x"), "不受存储异常影响");
});

test("回复引用与正文保持同键生命周期，迁移和失败恢复都不会丢掉卡片", () => {
  const storage = makeMemoryStorage();
  const store = createComposerTextStore({ storage, debounceMs: 10 });
  const first = { id: "quote-1", text: "需要保留的后端结论", truncated: false };
  const second = { id: "quote-2", text: "最新要求", truncated: true };

  assert.equal(store.addQuote("sess-a", first), true);
  assert.equal(store.getText("sess-a"), "");
  assert.deepEqual(store.getQuotes("sess-a"), [first]);

  store.setText("sess-a", "请解释");
  assert.deepEqual(store.getQuotes("sess-a"), [first]);
  store.setText("sess-a", "");
  assert.deepEqual(store.getQuotes("sess-a"), [first], "清空正文不应删除独立引用");

  store.restore("sess-a", {
    text: "原追问",
    quotes: [second]
  });
  assert.equal(store.getText("sess-a"), "原追问");
  assert.deepEqual(store.getQuotes("sess-a").map(quote => quote.id), ["quote-2", "quote-1"]);

  store.move("sess-a", "sess-b");
  assert.deepEqual(store.getQuotes("sess-a"), []);
  assert.equal(store.getText("sess-b"), "原追问");
  assert.equal(store.getQuotes("sess-b").length, 2);

  store.flush();
  const rehydrated = createComposerTextStore({ storage, debounceMs: 10 });
  assert.equal(rehydrated.getText("sess-b"), "原追问");
  assert.deepEqual(rehydrated.getQuotes("sess-b").map(quote => quote.id), ["quote-2", "quote-1"]);

  assert.equal(rehydrated.removeQuote("sess-b", "quote-2"), true);
  assert.equal(rehydrated.removeQuote("sess-b", "quote-1"), true);
  assert.equal(rehydrated.getText("sess-b"), "原追问");
  rehydrated.setText("sess-b", "");
  rehydrated.flush();
  assert.equal(storage.getItem(COMPOSER_TEXT_STORAGE_KEY), null);
});

test("R04/F03 内存与 200,000 内草稿完整保留超长正文与 emoji，超限或配额降级按 Unicode 边界裁切并锁定", () => {
  const sendEdgePayload = "文".repeat(MAX_DRAFT_TEXT_LENGTH) + "禁止发送";
  const storage = makeMemoryStorage();
  const store = createComposerTextStore({ storage });
  store.setText("sess-long", sendEdgePayload);
  store.flush();
  assert.equal(store.getText("sess-long"), sendEdgePayload, "内存中绝不得静默截断用户输入");
  assert.equal(store.isOverPersistLimit("sess-long"), false, "20,004 字在持久化上限内");

  const rehydrated = createComposerTextStore({ storage });
  assert.equal(rehydrated.getText("sess-long"), sendEdgePayload, "重启后必须完整保留尾部指令");
  assert.equal(rehydrated.getTruncatedFromLength("sess-long"), null);

  const emojiPayload = "A".repeat(MAX_PERSIST_DRAFT_TEXT_LENGTH - 1) + "📎请只输出摘要";
  const serialized = serializeTextDrafts({
    "sess-long": { text: emojiPayload, updatedAt: 100 },
  });
  const parsed = parseTextDrafts(serialized);
  assert.equal(parsed["sess-long"].text.isWellFormed(), true, "持久化裁切不得切断代理对");
  assert.equal(parsed["sess-long"].text.length, MAX_PERSIST_DRAFT_TEXT_LENGTH - 1);
  assert.equal(parsed["sess-long"].truncatedFromLength, emojiPayload.length);

  // 配额不足时自动降级到 MAX_DRAFT_TEXT_LENGTH 并记录 truncatedFromLength
  let attempts = 0;
  const quotaStorage = makeMemoryStorage();
  const origSetItem = quotaStorage.setItem;
  quotaStorage.setItem = (key, val) => {
    attempts += 1;
    if (attempts === 1) throw new Error("QuotaExceededError");
    origSetItem(key, val);
  };
  const quotaStore = createComposerTextStore({ storage: quotaStorage });
  quotaStore.setText("sess-q", sendEdgePayload);
  quotaStore.flush();
  assert.equal(quotaStore.getText("sess-q"), sendEdgePayload, "配额降级不得覆盖内存中的完整正文");
  const afterQuota = createComposerTextStore({ storage: quotaStorage });
  assert.equal(afterQuota.getText("sess-q").length, MAX_DRAFT_TEXT_LENGTH);
  assert.equal(afterQuota.getTruncatedFromLength("sess-q"), sendEdgePayload.length);
  afterQuota.acknowledgeTruncation("sess-q");
  assert.equal(afterQuota.getTruncatedFromLength("sess-q"), null);
});

test("R11 正文与附件按统一最近编辑时间保留，避免 __new__ 正文在而附件丢", () => {
  const textDrafts = {};
  const attDrafts = {};
  const textUpdatedAt = {};
  const attUpdatedAt = {};

  // 先创建 __new__，再创建 30 个会话
  textDrafts[NEW_SESSION_DRAFT_KEY] = { text: "新对话正文", updatedAt: 5000 };
  textUpdatedAt[NEW_SESSION_DRAFT_KEY] = 5000;
  attDrafts[NEW_SESSION_DRAFT_KEY] = [{
    id: "wsfile-new", kind: "file", name: "财务明细.xlsx", path: "财务明细.xlsx",
    mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 128, status: "ready",
  }];
  attUpdatedAt[NEW_SESSION_DRAFT_KEY] = 1000;

  for (let i = 1; i <= MAX_DRAFT_SESSIONS; i += 1) {
    const key = `sess-${i}`;
    textDrafts[key] = { text: `正文-${i}`, updatedAt: 1000 + i };
    textUpdatedAt[key] = 1000 + i;
    attDrafts[key] = [{
      id: `wsfile-${i}`, kind: "file", name: `f-${i}.txt`, path: `f-${i}.txt`,
      mime: "text/plain", size: 64, status: "ready",
    }];
    attUpdatedAt[key] = 1000 + i;
  }

  const retained = selectRetainedDraftKeys(textUpdatedAt, attUpdatedAt, MAX_DRAFT_SESSIONS);
  assert.equal(retained.size, MAX_DRAFT_SESSIONS);
  assert.equal(retained.has(NEW_SESSION_DRAFT_KEY), true, "最近编辑的 __new__ 必须保留");
  assert.equal(retained.has("sess-1"), false, "最早未编辑的会话应同时淘汰");

  const keptText = parseTextDrafts(serializeTextDrafts(textDrafts, { retainedKeys: retained }));
  const keptAtt = parseAttachmentDrafts(serializeAttachmentDrafts(attDrafts, { retainedKeys: retained }));
  assert.equal(keptText[NEW_SESSION_DRAFT_KEY]?.text, "新对话正文");
  assert.equal(keptAtt[NEW_SESSION_DRAFT_KEY]?.[0]?.name, "财务明细.xlsx");
  assert.equal("sess-1" in keptText, false);
  assert.equal("sess-1" in keptAtt, false);

  // 缺失附件分离提示
  const partitioned = partitionRestoredAttachments(
    [
      { id: "wsfile-ok", kind: "file", name: "ok.txt", path: "ok.txt", mime: "text/plain", size: 1, status: "ready" },
      { id: "wsfile-bad", kind: "file", name: "missing.xlsx", path: "", mime: "text/plain", size: 1, status: "ready" },
    ],
    att => Boolean(att.path),
  );
  assert.equal(partitioned.readable.length, 1);
  assert.deepEqual(partitioned.missingNames, ["missing.xlsx"]);
});

test("F05 编辑最旧 s0 正文 flush 时同步刷新附件持久化，失效附件标为 failed", () => {
  const storage = makeMemoryStorage();
  const attDrafts = {};
  const attUpdatedAt = {};
  const textStore = createComposerTextStore({ storage, debounceMs: 5 });

  // 预置 s0..s30 共 31 份草稿与附件
  for (let i = 0; i <= MAX_DRAFT_SESSIONS; i += 1) {
    const key = `s${i}`;
    textStore.setText(key, `正文-${i}`);
    attDrafts[key] = [{
      id: `wsfile-${i}`, kind: "file", name: `f-${i}.txt`, path: `f-${i}.txt`,
      mime: "text/plain", size: 10, status: "ready",
    }];
    attUpdatedAt[key] = 100 + i;
  }
  textStore.setRetainedKeysResolver((textUpdatedAt) =>
    selectRetainedDraftKeys(textUpdatedAt, attUpdatedAt, MAX_DRAFT_SESSIONS),
  );
  textStore.setAfterPersistListener((retainedKeys) => {
    const serialized = serializeAttachmentDrafts(attDrafts, { retainedKeys, updatedAtByKey: attUpdatedAt });
    storage.setItem("creaone.composerAttachmentDrafts.v1", serialized);
  });

  // 只编辑最旧 s0 正文并 flush
  textStore.setText("s0", "请阅读附件");
  textStore.flush();

  const restoredText = parseTextDrafts(storage.getItem(COMPOSER_TEXT_STORAGE_KEY));
  const restoredAtt = parseAttachmentDrafts(storage.getItem("creaone.composerAttachmentDrafts.v1"));
  assert.equal(restoredText.s0?.text, "请阅读附件");
  assert.equal(restoredAtt.s0?.[0]?.name, "f-0.txt", "文本 flush 必须用同一份 retainedKeys 同步保留 s0 附件");

  // 服务端返回不可用项时标为 failed 并保留记录
  const applied = applyUnavailableAttachments(
    [
      { id: "wsfile-keep", kind: "file", name: "keep.txt", path: "keep.txt", mime: "text/plain", size: 1, status: "ready" },
      { id: "wsfile-gone", kind: "file", name: "gone.txt", path: "gone.txt", mime: "text/plain", size: 1, status: "ready" },
    ],
    [{ kind: "file", path: "gone.txt" }],
  );
  assert.deepEqual(applied.missingNames, ["gone.txt"]);
  assert.equal(applied.next[0].status, "ready");
  assert.equal(applied.next[1].status, "failed");
  assert.match(applied.next[1].error ?? "", /不可读/u);
});

test("G01 编辑历史消息后取消，完整快照原子恢复 truncatedFromLength 且未核对前保持 sendBlocked", () => {
  const payload = "文".repeat(22_000) + "禁止发送";
  const storage = makeMemoryStorage();
  const origSetItem = storage.setItem;
  let quotaFailOnce = true;
  storage.setItem = (key, value) => {
    if (quotaFailOnce && value.length > 21_000) {
      quotaFailOnce = false;
      throw new Error("QuotaExceededError");
    }
    origSetItem(key, value);
  };

  const writer = createComposerTextStore({ storage });
  writer.setText("s1", payload);
  const firstPersist = writer.flush();
  assert.equal(firstPersist.ok, true);
  assert.equal(firstPersist.degradedTruncation, true);

  // 模拟重启恢复
  const reopened = createComposerTextStore({ storage });
  assert.equal(reopened.getText("s1").length, MAX_DRAFT_TEXT_LENGTH);
  assert.equal(reopened.getTruncatedFromLength("s1"), 22_004);
  assert.equal(evaluateComposerBudget(reopened.getText("s1"), [], MAX_DRAFT_TEXT_LENGTH, reopened.getTruncatedFromLength("s1")).sendBlocked, true);

  // 模拟开始编辑历史消息（先捕获快照，再替换成历史消息）
  const beforeEdit = reopened.captureSnapshot("s1");
  reopened.restoreSnapshot("s1", { text: "昨天的消息", quotes: [], truncatedFromLength: null });
  assert.equal(reopened.getText("s1"), "昨天的消息");
  assert.equal(reopened.getTruncatedFromLength("s1"), null);

  // 模拟取消编辑，完整原子恢复
  reopened.restoreSnapshot("s1", beforeEdit);
  assert.equal(reopened.getText("s1").length, MAX_DRAFT_TEXT_LENGTH);
  assert.equal(reopened.getTruncatedFromLength("s1"), 22_004);

  // 模拟普通 setText 改写正文不会静默解除锁定（保持 20,000 字符，排除 overLimit 干扰）
  reopened.setText("s1", reopened.getText("s1").slice(0, -1) + "!");
  assert.equal(reopened.getText("s1").length, MAX_DRAFT_TEXT_LENGTH);
  assert.equal(reopened.getTruncatedFromLength("s1"), 22_004);
  assert.equal(evaluateComposerBudget(reopened.getText("s1"), [], MAX_DRAFT_TEXT_LENGTH, reopened.getTruncatedFromLength("s1")).sendBlocked, true);

  // 切会话、落盘并再次重启仍保留锁定
  reopened.flush();
  const restartedAgain = createComposerTextStore({ storage });
  assert.equal(restartedAgain.getTruncatedFromLength("s1"), 22_004);
  assert.equal(evaluateComposerBudget(restartedAgain.getText("s1"), [], MAX_DRAFT_TEXT_LENGTH, restartedAgain.getTruncatedFromLength("s1")).sendBlocked, true);

  // 仅显式确认核对后才解除
  restartedAgain.acknowledgeTruncation("s1");
  assert.equal(restartedAgain.getTruncatedFromLength("s1"), null);
  assert.equal(evaluateComposerBudget(restartedAgain.getText("s1"), [], MAX_DRAFT_TEXT_LENGTH, restartedAgain.getTruncatedFromLength("s1")).sendBlocked, false);
});

test("G02 存储空间不足时绝不静默淘汰已保存的旧会话正文或附件", () => {
  const data = new Map();
  let denyAll = false;
  const storage = {
    getItem: key => data.get(key) ?? null,
    setItem(key, val) {
      if (denyAll || val.length > 23_000) throw new Error("QuotaExceededError");
      data.set(key, val);
    },
    removeItem: key => data.delete(key),
  };
  const attA = { id: "wsfile-a", kind: "file", path: "a.csv", name: "a.csv", mime: "text/csv", size: 12, status: "ready" };
  let afterPersistCalls = 0;
  const statuses = [];
  const store = createComposerTextStore({ storage });
  store.setRetainedKeysResolver(ts => selectRetainedDraftKeys(ts, { A: 1 }));
  store.setAfterPersistListener(retainedKeys => {
    afterPersistCalls += 1;
    storage.setItem("files", serializeAttachmentDrafts({ A: [attA] }, { retainedKeys }));
  });
  store.setPersistStatusListener(res => statuses.push(res));

  store.setText("A", "a".repeat(16_000));
  const resA = store.flush();
  assert.equal(resA.ok, true);
  assert.equal(afterPersistCalls, 1);

  // 写 B 触发配额不足（A 和 B 均未超过 20,000，不得删 A 写 B，也不得触发 afterPersistListener）
  store.setText("B", "b".repeat(16_000));
  const resB1 = store.flush();
  assert.equal(resB1.ok, false);
  assert.deepEqual(resB1.unsavedKeys, ["B"]);
  assert.equal(afterPersistCalls, 1, "文本写失败时不得触发附件同步覆盖");
  assert.deepEqual(Object.keys(parseTextDrafts(data.get(COMPOSER_TEXT_STORAGE_KEY))), ["A"]);
  assert.deepEqual(Object.keys(parseAttachmentDrafts(data.get("files"))), ["A"]);

  // 连续第二次失败同样完整保留 A
  const resB2 = store.flush();
  assert.equal(resB2.ok, false);
  assert.deepEqual(Object.keys(parseTextDrafts(data.get(COMPOSER_TEXT_STORAGE_KEY))), ["A"]);

  // 完全禁写时同样保留原有 A 快照
  denyAll = true;
  store.setText("A", "a-modified");
  const resDeny = store.flush();
  assert.equal(resDeny.ok, false);
  assert.equal(parseTextDrafts(data.get(COMPOSER_TEXT_STORAGE_KEY)).A?.text.length, 16_000);
  assert.ok(statuses.some(item => !item.ok && item.unsavedKeys.includes("B")));
});

test("G03 可定位的失效附件在两次重启后仍保留 failed 状态，无定位临时失败项不持久化，文件复原后可恢复 ready", () => {
  const serverFileId = "0123456789abcdef01234567";
  const readyFile = { id: "wsfile-ok", kind: "file", name: "ok.txt", path: "ok.txt", mime: "text/plain", size: 1, status: "ready" };
  const goneFile = { id: "wsfile-gone", kind: "file", name: "gone.txt", path: "gone.txt", mime: "text/plain", size: 2, status: "ready" };
  const goneServerFile = { id: serverFileId, kind: "file", name: "uploaded.pdf", mime: "application/pdf", size: 10, status: "ready" };
  const tempFailed = { id: "img-temp-1", kind: "image", name: "tmp.png", mime: "image/png", size: 5, status: "failed", error: "network" };

  // 仅一个失效工作区文件 + 1 正常 + 1 服务端附件 + 1 无定位临时失败项
  const marked = applyUnavailableAttachments(
    [readyFile, goneFile, goneServerFile, tempFailed],
    [{ kind: "file", path: "gone.txt" }, { kind: "file", id: serverFileId }],
  );
  const pass1 = parseAttachmentDrafts(serializeAttachmentDrafts({ A: marked.next }));
  assert.equal(pass1.A.length, 3, "无定位临时失败项不应持久化，但可定位缺件必须保留");
  assert.equal(pass1.A[0].status, "ready");
  assert.equal(pass1.A[1].status, "failed");
  assert.equal(pass1.A[2].status, "failed");

  // 第二次重启：再次序列化并回读，缺件记录仍完整存活
  const pass2 = parseAttachmentDrafts(serializeAttachmentDrafts(pass1));
  assert.equal(pass2.A[1].status, "failed");
  assert.equal(pass2.A[1].path, "gone.txt");
  assert.equal(pass2.A[2].status, "failed");
  assert.equal(pass2.A[2].id, serverFileId);

  // 在线复查入参必须同时覆盖 ready 与可定位 failed
  const checkable = draftsToCheckableAttachmentInputs(pass2.A);
  assert.equal(checkable.length, 3);

  // 文件复原后经 reconcileCheckedAttachments 恢复 ready
  const recovered = reconcileCheckedAttachments(pass2.A, [{ kind: "file", path: "gone.txt" }], []);
  assert.deepEqual(recovered.recoveredNames, ["gone.txt"]);
  assert.equal(recovered.next[1].status, "ready");
  assert.equal(recovered.next[2].status, "failed");

  // 仅有一个失效附件的场景
  const singlePass1 = serializeAttachmentDrafts({ A: [pass2.A[1]] });
  assert.ok(singlePass1.includes('"unavailable":true'));
  const singlePass2 = parseAttachmentDrafts(singlePass1);
  assert.equal(singlePass2.A[0].status, "failed");
});

test("G05 createAttachmentCheckTracker 分离在途与已完成状态，支持 A→B→A 重查、重连清空与代次保护", () => {
  const tracker = createAttachmentCheckTracker();
  const sigA = "sess-a|native|p:gone.txt";

  // A 发起校验 -> 未返回时切走 B（取消释放）
  const t1 = tracker.begin(sigA);
  assert.ok(t1 !== null);
  assert.equal(tracker.begin(sigA), null, "在途期间重复触发应去重");
  tracker.cancel(sigA, t1);
  tracker.invalidateSession("sess-a");

  // 切回 A：必须能发起第二次校验，且旧 token t1 的迟到回包不得误清或误完成 t2
  const t2 = tracker.begin(sigA);
  assert.ok(t2 !== null && t2 !== t1);
  assert.equal(tracker.finish(sigA, t1, true), false, "过期代次 t1 不得影响 t2");
  tracker.cancel(sigA, t1);
  assert.equal(tracker.begin(sigA), null, "t1 的取消不得清除 t2 的在途标记");

  // t2 正常完成后进入 completed
  assert.equal(tracker.finish(sigA, t2, true), true);
  assert.equal(tracker.begin(sigA), null, "已完成同一签名不再重复请求");

  // 断线重连清空后可再次复查
  tracker.resetAll();
  const t3 = tracker.begin(sigA);
  assert.ok(t3 !== null && t3 !== t2);
});

test("H01 统一两阶段提交：正文失败不写附件，附件失败回滚正文，重建只接受同版组合", () => {
  const db = new Map();
  let maxLen = 18_000;
  let failAtt = false;
  const storage = {
    getItem: key => db.get(key) ?? null,
    setItem(key, val) {
      if (key === COMPOSER_TEXT_STORAGE_KEY && val.length > maxLen) throw new Error("QuotaExceededError");
      if (key === "files" && failAtt) throw new Error("QuotaExceededError");
      db.set(key, val);
    },
    removeItem: key => db.delete(key),
  };

  let attState = {
    A: [{ id: "wsfile-cur", kind: "file", path: "current.csv", name: "current.csv", mime: "text/csv", size: 10, status: "ready" }],
  };
  const store = createComposerTextStore({ storage });
  store.setRetainedKeysResolver(ts => selectRetainedDraftKeys(ts, { A: 1 }));
  store.setAttachmentPersister(retainedKeys => {
    try {
      storage.setItem("files", serializeAttachmentDrafts(attState, { retainedKeys }));
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  store.setText("A", "a".repeat(16_000));
  assert.equal(store.flush().ok, true);

  // 场景 1：改为 19,000 字并替换附件，正文超配额失败 -> 存储仍保持 16,000 + current.csv
  attState = {
    A: [{ id: "wsfile-new", kind: "file", path: "new.csv", name: "new.csv", mime: "text/csv", size: 10, status: "ready" }],
  };
  store.setText("A", "b".repeat(19_000));
  const res1 = store.flush();
  assert.equal(res1.ok, false);
  assert.equal(parseTextDrafts(db.get(COMPOSER_TEXT_STORAGE_KEY)).A?.text.length, 16_000);
  assert.equal(parseAttachmentDrafts(db.get("files")).A?.[0]?.name, "current.csv");

  // 场景 2：放开正文配额但让第二步附件写失败 -> 正文必须回滚到 16,000，避免旧附件配新正文
  maxLen = 50_000;
  failAtt = true;
  const res2 = store.flush();
  assert.equal(res2.ok, false);
  assert.equal(parseTextDrafts(db.get(COMPOSER_TEXT_STORAGE_KEY)).A?.text.length, 16_000);
  assert.equal(parseAttachmentDrafts(db.get("files")).A?.[0]?.name, "current.csv");
});

test("H02 只修改 B 时，未编辑的 30,000 字旧长稿 A 绝不被裁切缩短", () => {
  const db = new Map();
  const storage = {
    getItem: key => db.get(key) ?? null,
    setItem(key, val) {
      if (val.length > 39_500) throw new Error("QuotaExceededError");
      db.set(key, val);
    },
    removeItem: key => db.delete(key),
  };
  const open = () => createComposerTextStore({ storage });
  const s = open();
  const aText = "A".repeat(29_996) + "禁止发送";
  s.setText("A", aText);
  assert.equal(s.flush().ok, true);

  s.setText("B", "B".repeat(16_000));
  const resB = s.flush();
  assert.equal(resB.ok, false);
  assert.equal(resB.degradedTruncation, false);
  assert.deepEqual(resB.unsavedKeys, ["B"]);
  assert.equal(open().getText("A"), aText, "A 的完整正文与末句必须一字不差保留");
  assert.equal(open().getText("B"), "");
});

test("H04 截断草稿粘贴到等长/超长再撤销后，仍保持未核对锁定并阻断发送", () => {
  const db = new Map();
  const storage = {
    getItem: key => db.get(key) ?? null,
    setItem(key, val) {
      if (val.length > 20_500) throw new Error("QuotaExceededError");
      db.set(key, val);
    },
    removeItem: key => db.delete(key),
  };
  const open = () => createComposerTextStore({ storage });
  const initial = open();
  initial.setText("A", "A".repeat(22_000) + "禁止发送");
  assert.equal(initial.flush().degradedTruncation, true);

  const s = open();
  const prefix = s.getText("A");
  const before = s.getTruncatedFromLength("A");
  assert.equal(before, 22_004);

  // 粘贴等长无关文字再撤销
  s.setText("A", prefix + "X".repeat(before - prefix.length));
  assert.equal(s.getTruncatedFromLength("A"), 22_004);
  // 再粘贴超长文字再撤销
  s.setText("A", prefix + "Y".repeat(5_000));
  assert.equal(s.getTruncatedFromLength("A"), 22_004);
  s.setText("A", prefix);
  assert.equal(s.getTruncatedFromLength("A"), 22_004);
  s.flush();

  const restarted = open();
  const after = restarted.getTruncatedFromLength("A");
  assert.equal(after, 22_004);
  assert.equal(evaluateComposerBudget(restarted.getText("A"), [], undefined, after).sendBlocked, true);

  // 仅显式核对后才解除
  restarted.acknowledgeTruncation("A");
  assert.equal(restarted.getTruncatedFromLength("A"), null);
  assert.equal(evaluateComposerBudget(restarted.getText("A"), [], undefined, restarted.getTruncatedFromLength("A")).sendBlocked, false);
});

test("P2 单快照原子持久化：单次 setItem 提交正文与附件，物理消除双键写入间隙并兼容旧双键迁移", () => {
  const db = new Map();
  let setItemCount = 0;
  let maxLen = 18_500;
  const seenIntermediateStates = [];
  const storage = {
    getItem: key => db.get(key) ?? null,
    setItem(key, val) {
      setItemCount += 1;
      assert.equal(key, COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY, "原子模式下只允许写入单个 v2 快照键");
      if (val.length > maxLen) throw new Error("QuotaExceededError");
      db.set(key, val);
      seenIntermediateStates.push(loadAtomicDraftSnapshot(storage));
    },
    removeItem: key => db.delete(key),
  };

  let attState = {
    A: [{ id: "wsfile-cur", kind: "file", path: "current.csv", name: "current.csv", mime: "text/csv", size: 10, status: "ready" }],
  };
  const attUpdatedAt = { A: 100 };
  const store = createComposerTextStore({ storage });
  store.setRetainedKeysResolver(ts => selectRetainedDraftKeys(ts, attUpdatedAt));
  store.setAttachmentSnapshotProvider(() => ({ map: attState, updatedAtByKey: attUpdatedAt }));

  // 首次保存：16,000 字 + current.csv，严格只有 1 次 setItem
  store.setText("A", "a".repeat(16_000));
  const res1 = store.flush();
  assert.equal(res1.ok, true);
  assert.equal(setItemCount, 1);
  const snap1 = loadAtomicDraftSnapshot(storage);
  assert.equal(snap1.source, "v2");
  assert.equal(snap1.commitId, 1);
  assert.equal(snap1.texts.A?.text.length, 16_000);
  assert.equal(snap1.attachments.A?.[0]?.name, "current.csv");

  // 改为 19,000 字 + new.csv，超过 18,500 配额：仅尝试 1 次 setItem 并失败，旧 v2 快照完全不变
  setItemCount = 0;
  attState = {
    A: [{ id: "wsfile-new", kind: "file", path: "new.csv", name: "new.csv", mime: "text/csv", size: 10, status: "ready" }],
  };
  store.setText("A", "b".repeat(19_000));
  const resFail = store.flush();
  assert.equal(resFail.ok, false);
  assert.equal(setItemCount, 1, "配额失败时不写其他键，也不做双键撕裂写入");
  const afterFail = loadAtomicDraftSnapshot(storage);
  assert.equal(afterFail.commitId, 1);
  assert.equal(afterFail.texts.A?.text.length, 16_000);
  assert.equal(afterFail.attachments.A?.[0]?.name, "current.csv");

  // 放开配额再次提交：单次 setItem 同时推进正文与附件到 commitId=2，无任何中间不一致态
  setItemCount = 0;
  maxLen = 50_000;
  seenIntermediateStates.length = 0;
  const res2 = store.flush();
  assert.equal(res2.ok, true);
  assert.equal(setItemCount, 1);
  assert.equal(seenIntermediateStates.length, 1);
  assert.equal(seenIntermediateStates[0].commitId, 2);
  assert.equal(seenIntermediateStates[0].texts.A?.text.length, 19_000);
  assert.equal(seenIntermediateStates[0].attachments.A?.[0]?.name, "new.csv");

  // 清空后不复活旧双键
  db.set(COMPOSER_TEXT_STORAGE_KEY, JSON.stringify({ legacy: { text: "old", updatedAt: 1 } }));
  db.set(COMPOSER_ATTACHMENTS_STORAGE_KEY, JSON.stringify({ legacy: attState.A }));
  store.clearAll();
  assert.equal(loadAtomicDraftSnapshot(storage).source, "empty");

  // 无 v2 时自动从旧双键兼容迁移读取
  const legacyDb = new Map([
    [COMPOSER_TEXT_STORAGE_KEY, JSON.stringify({ S: { text: "旧正文", updatedAt: 5 } })],
    [COMPOSER_ATTACHMENTS_STORAGE_KEY, JSON.stringify({ S: [{ id: "wsfile-old", kind: "file", path: "old.csv", name: "old.csv", mime: "text/csv", size: 1, status: "ready" }] })],
  ]);
  const legacyStorage = {
    getItem: key => legacyDb.get(key) ?? null,
    setItem: (key, val) => legacyDb.set(key, val),
    removeItem: key => legacyDb.delete(key),
  };
  const migrated = loadAtomicDraftSnapshot(legacyStorage);
  assert.equal(migrated.source, "legacy");
  assert.equal(migrated.texts.S?.text, "旧正文");
  assert.equal(migrated.attachments.S?.[0]?.name, "old.csv");

  // 仅修改附件且配额不足：flush(["A"]) 失败时 unsavedKeys 含 "A"，监听器收到 !result.ok，旧快照完好
  const attStatuses = [];
  const attOnlyStore = createComposerTextStore({ storage });
  attOnlyStore.setRetainedKeysResolver(ts => selectRetainedDraftKeys(ts, attUpdatedAt));
  attOnlyStore.setAttachmentSnapshotProvider(() => ({ map: attState, updatedAtByKey: attUpdatedAt }));
  attOnlyStore.setPersistStatusListener(res => attStatuses.push(res));
  maxLen = 50_000;
  attState = {
    A: [{ id: "wsfile-base", kind: "file", path: "base.csv", name: "base.csv", mime: "text/csv", size: 10, status: "ready" }],
  };
  attOnlyStore.setText("A", "稳定正文");
  assert.equal(attOnlyStore.flush().ok, true);

  maxLen = 100;
  attState = {
    A: [
      { id: "wsfile-base", kind: "file", path: "base.csv", name: "base.csv", mime: "text/csv", size: 10, status: "ready" },
      { id: "wsfile-extra", kind: "file", path: "extra.csv", name: "extra.csv", mime: "text/csv", size: 10, status: "ready" },
    ],
  };
  const attOnlyFail = attOnlyStore.flush(["A"]);
  assert.equal(attOnlyFail.ok, false);
  assert.deepEqual(attOnlyFail.unsavedKeys, ["A"]);
  assert.equal(attStatuses.at(-1)?.ok, false);
  assert.equal(loadAtomicDraftSnapshot(storage).attachments.A?.length, 1);
  assert.equal(loadAtomicDraftSnapshot(storage).attachments.A?.[0]?.name, "base.csv");

  // 无参 flush() 失败时 persistStatusListener 同样收到 !result.ok
  const plainFail = attOnlyStore.flush();
  assert.equal(plainFail.ok, false);
  assert.equal(attStatuses.at(-1)?.ok, false);
});
