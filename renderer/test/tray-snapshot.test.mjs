import assert from "node:assert/strict";
import test from "node:test";
import {
  TRAY_SNAPSHOT_STORAGE_KEY,
  captureChatScroll,
  clearTraySnapshot,
  parseTraySnapshot,
  patchTraySnapshot,
  readTraySnapshot,
  restoreChatScroll
} from "../src/utils/traySnapshot.ts";

function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: key => { map.delete(key); },
  };
}

function chatContainer(scrollTop, nodes) {
  return {
    scrollTop,
    scrollHeight: 2000,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 100 }),
    querySelectorAll: () => nodes,
  };
}

test("托盘快照按字段合并且容错非法记录", () => {
  const storage = memoryStorage();
  patchTraySnapshot({ activeSessionId: "session-a", activeWorkspaceId: "workspace-a" }, storage);
  patchTraySnapshot({ scroll: { sessionId: "session-a", atBottom: false, messageId: "msg-3", offset: -8, scrollTop: 400 } }, storage);
  const snapshot = readTraySnapshot(storage);
  assert.equal(snapshot?.activeSessionId, "session-a");
  assert.equal(snapshot?.activeWorkspaceId, "workspace-a");
  assert.equal(snapshot?.scroll?.messageId, "msg-3");
  assert.ok(snapshot.savedAt > 0);

  storage.setItem(TRAY_SNAPSHOT_STORAGE_KEY, "{bad");
  assert.equal(readTraySnapshot(storage), null);
  assert.equal(parseTraySnapshot(JSON.stringify({ activeSessionId: 42, scroll: { sessionId: "x", atBottom: true, offset: "bad" } }))?.scroll?.offset, 0);

  clearTraySnapshot(storage);
  assert.equal(storage.getItem(TRAY_SNAPSHOT_STORAGE_KEY), null);
});

test("聊天位置用消息锚点和相对偏移恢复，贴底状态单独保留", () => {
  const nodes = [
    { dataset: { messageId: "msg-1" }, getBoundingClientRect: () => ({ top: 50, bottom: 200 }) },
    { dataset: { messageId: "msg-2" }, getBoundingClientRect: () => ({ top: 220, bottom: 400 }) },
  ];
  const source = chatContainer(200, nodes);
  const captured = captureChatScroll("session-a", source);
  assert.deepEqual(captured, {
    sessionId: "session-a", atBottom: false, messageId: "msg-1", offset: -50, scrollTop: 200
  });

  const restored = chatContainer(0, [
    { dataset: { messageId: "msg-1" }, getBoundingClientRect: () => ({ top: 260, bottom: 410 }) },
  ]);
  restoreChatScroll(restored, captured);
  assert.equal(restored.scrollTop, 210);

  const bottom = captureChatScroll("session-a", chatContainer(1400, nodes));
  assert.equal(bottom.atBottom, true);
  const restoredBottom = chatContainer(0, []);
  restoreChatScroll(restoredBottom, bottom);
  assert.equal(restoredBottom.scrollTop, 2000);
});
