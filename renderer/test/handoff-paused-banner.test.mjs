import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const banner = readFileSync(new URL("../src/components/HandoffPausedBanner.tsx", import.meta.url), "utf8");
const chatStage = readFileSync(new URL("../src/components/ChatStage.tsx", import.meta.url), "utf8");

test("交接送达未知待核对项在对话区可见，并提供明确重选与放弃入口", () => {
  assert.match(chatStage, /<HandoffPausedBanner/u);
  assert.match(banner, /getPausedHandoffs\(sessionId, harnessId\)/u);
  assert.match(banner, /entry\.status === "paused"/u);
  assert.match(banner, /送达未知，已暂停待核对，不会自动重发/u);
  // 重选复用交接确认 API 的 reselect，放弃复用取消 API，均非自动重发。
  assert.match(banner, /confirmHandoffSelection\(sessionId, \{ harnessId, kind: "reselect", id: item\.id \}\)/u);
  assert.match(banner, /cancelHandoffSelection\(sessionId, \{ harnessId, id: item\.id \}\)/u);
  assert.match(banner, /重新发送/u);
  assert.match(banner, /放弃/u);
});
