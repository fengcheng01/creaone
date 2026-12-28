/**
 * G04 回归测试：模拟 React 18 推迟 setState(updater) 执行的异步附件上传与长文转附件保护
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createComposerTextStore } from "../src/utils/composerDraft.ts";

/** 构造与 workbench.tsx 一致的同步权威 ref 附件提交控制器，并模拟 React 推迟渲染提交 */
function createAttachmentCoordinator() {
  let state = {};
  const ref = { current: state };
  const queuedReactUpdates = [];

  const commitAttachmentDrafts = (updater) => {
    const prev = ref.current;
    const next = updater(prev);
    if (next === prev) return;
    ref.current = next;
    // 故意推迟 React state 提交，模拟生产构建中 await 后仍未重渲染的时序窗口
    queuedReactUpdates.push(() => {
      state = next;
    });
  };

  const addAttachmentsForKey = (draftKey, list) => {
    commitAttachmentDrafts((prev) => {
      const current = prev[draftKey] ?? [];
      const next = [...current, ...list];
      return { ...prev, [draftKey]: next };
    });
  };

  const updateAttachmentForKey = (draftKey, id, patch) => {
    let touched = false;
    commitAttachmentDrafts((prev) => {
      const current = prev[draftKey];
      if (!current || current.length === 0) return prev;
      const next = current.map((item) => {
        if (item.id !== id) return item;
        touched = true;
        return { ...item, ...patch };
      });
      return touched ? { ...prev, [draftKey]: next } : prev;
    });
    return touched;
  };

  const removeAttachmentForKey = (draftKey, id) => {
    commitAttachmentDrafts((prev) => {
      const current = prev[draftKey];
      if (!current) return prev;
      const remaining = current.filter((item) => item.id !== id);
      const next = { ...prev };
      if (remaining.length === 0) delete next[draftKey];
      else next[draftKey] = remaining;
      return next;
    });
  };

  const flushReact = () => {
    while (queuedReactUpdates.length > 0) {
      queuedReactUpdates.shift()();
    }
  };

  return {
    getState: () => state,
    getRef: () => ref.current,
    addAttachmentsForKey,
    updateAttachmentForKey,
    removeAttachmentForKey,
    flushReact,
  };
}

test("G04 React 推迟提交时异步上传成功仍立即返回 readyIds，不误报失败且不产生重复附件", async () => {
  const coord = createAttachmentCoordinator();
  const textStore = createComposerTextStore({ storage: null });
  const originText = "文".repeat(20_001);
  textStore.setText("sess-a", originText);
  let activeSessionId = "sess-a";
  let uploadCalls = 0;

  const enqueueOne = async (fileName, uploadImpl) => {
    const draftKey = activeSessionId;
    const existing = coord.getRef()[draftKey] ?? [];
    if (existing.length >= 12) {
      return { draftKey, readyIds: [], failedCount: 0, rejectedByLimit: 1, ok: false };
    }
    const localId = `file-local-${uploadCalls + 1}`;
    coord.addAttachmentsForKey(draftKey, [{ id: localId, kind: "file", name: fileName, status: "uploading" }]);
    try {
      uploadCalls += 1;
      const meta = await uploadImpl();
      const applied = coord.updateAttachmentForKey(draftKey, localId, { id: meta.id, status: "ready" });
      const finalReady = (coord.getRef()[draftKey] ?? [])
        .filter((item) => item.id === meta.id && item.status === "ready")
        .map((item) => item.id);
      return {
        draftKey,
        readyIds: applied ? finalReady : [],
        failedCount: applied ? 0 : 1,
        rejectedByLimit: 0,
        ok: applied && finalReady.length === 1,
      };
    } catch {
      coord.updateAttachmentForKey(draftKey, localId, { status: "failed", error: "boom" });
      return { draftKey, readyIds: [], failedCount: 1, rejectedByLimit: 0, ok: false };
    }
  };

  // 1. 延迟成功：React 尚未 flush 时也必须立即拿到 ok=true 与合法 serverId
  const serverId = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const result = await enqueueOne("长文.txt", async () => {
    await new Promise((r) => setTimeout(r, 20));
    return { id: serverId };
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.readyIds, [serverId]);
  assert.equal(uploadCalls, 1);
  coord.flushReact();
  assert.equal(coord.getState()["sess-a"].length, 1);
  assert.equal(coord.getState()["sess-a"][0].id, serverId);

  // 2. 上传途中被用户移除 -> 不得判定为成功
  const removedOutcome = await enqueueOne("removed.txt", async () => {
    coord.removeAttachmentForKey("sess-a", `file-local-${uploadCalls}`);
    return { id: "bbbbbbbbbbbbbbbbbbbbbbbb" };
  });
  assert.equal(removedOutcome.ok, false);
  assert.deepEqual(removedOutcome.readyIds, []);

  // 3. 上传途中切换会话 -> 返回结果仍绑定原会话键，不覆盖新会话
  textStore.setText("sess-b", "新会话正文");
  const switchOutcome = await enqueueOne("switch.txt", async () => {
    activeSessionId = "sess-b";
    return { id: "cccccccccccccccccccccccc" };
  });
  assert.equal(switchOutcome.draftKey, "sess-a");
  assert.equal(textStore.getText("sess-b"), "新会话正文");

  // 4. 切回 sess-a，上传失败 -> 保留原文且 ok=false
  activeSessionId = "sess-a";
  const failOutcome = await enqueueOne("fail.txt", async () => {
    throw new Error("upload failed");
  });
  assert.equal(failOutcome.ok, false);
  assert.equal(failOutcome.failedCount, 1);
  assert.equal(textStore.getText("sess-a"), originText);

  // 5. 满 12 个附件 -> 拒绝且不再发起上传请求
  for (let i = coord.getRef()["sess-a"].length; i < 12; i += 1) {
    coord.addAttachmentsForKey("sess-a", [{ id: `ws-${i}`, kind: "file", name: `f${i}.txt`, path: `f${i}.txt`, status: "ready" }]);
  }
  const beforeLimitCalls = uploadCalls;
  const limitOutcome = await enqueueOne("overflow.txt", async () => ({ id: "dddddddddddddddddddddddd" }));
  assert.equal(limitOutcome.ok, false);
  assert.equal(limitOutcome.rejectedByLimit, 1);
  assert.equal(uploadCalls, beforeLimitCalls);
});
