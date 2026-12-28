import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { copyTextWithHost } from "../src/utils/chatUi.ts";

const command = "npm install -g @openai/codex@latest";

test("升级命令通过原生剪贴板精确复制，且不调用浏览器降级", async () => {
  let copied;
  const result = await copyTextWithHost(command, { copyText: async text => { copied = text; return true; } }, async () => assert.fail("不应降级"));
  assert.equal(copied, command);
  assert.equal(result, true);
});

test("原生剪贴板明确失败或抛错时不伪报成功；浏览器环境可降级", async () => {
  for (const host of [{ copyText: async () => false }, { copyText: async () => { throw Error("copy failed"); } }]) {
    assert.equal(await copyTextWithHost(command, host, async () => assert.fail("不应忽略宿主失败")), false);
  }
  let copied;
  assert.equal(await copyTextWithHost(command, {}, async text => { copied = text; return true; }), true);
  assert.equal(copied, command);
  assert.equal(await copyTextWithHost(command, {}, async () => false), false);
});

test("按钮只有复制成功才提示成功，失败展示可手动复制的命令", () => {
  const source = readFileSync(new URL("../src/components/settings/HarnessesTab.tsx", import.meta.url), "utf8");
  assert.ok(source.includes("const copied = await copyTextWithHost(command)"));
  assert.ok(source.includes('if (copied) pushToast("已复制升级命令")'));
  assert.ok(source.includes('else pushToast("复制失败，请手动复制升级命令", "error")'));
  assert.ok(source.includes('readOnly value={failedCopyCommand}'));
});
