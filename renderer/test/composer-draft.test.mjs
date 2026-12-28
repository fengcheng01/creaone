/**
 * 输入框文本与附件草稿序列化、限额校验及外部 Store 生命周期单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPOSER_TEXT_STORAGE_KEY,
  MAX_COMPOSER_REPLY_QUOTES,
  MAX_DRAFT_QUOTE_CHARS,
  MAX_DRAFT_SESSIONS,
  MAX_DRAFT_TEXT_LENGTH,
  MAX_PERSIST_DRAFT_TEXT_LENGTH,
  NEW_SESSION_DRAFT_KEY,
  applyUnavailableAttachments,
  createComposerTextStore,
  draftKeyForSession,
  parseAttachmentDrafts,
  parseTextDrafts,
  partitionRestoredAttachments,
  selectRetainedDraftKeys,
  serializeAttachmentDrafts,
  serializeTextDrafts
} from "../src/utils/composerDraft.ts";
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
