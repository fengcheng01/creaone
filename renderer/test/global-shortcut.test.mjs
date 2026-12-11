/**
 * 全局唤起快捷键切换（先注册后保存、保存失败回滚）的纯函数单测
 */

import test from "node:test";
import assert from "node:assert/strict";
import { changeGlobalShortcut } from "../src/utils/globalShortcut.ts";

const next = "CommandOrControl+Shift+K";
const previous = "Alt+Space";

function host(applyResult = true, saveResult = { globalShortcut: next }) {
  const calls = [];
  return {
    calls,
    apply: async value => {
      calls.push("apply:" + value);
      return typeof applyResult === "function" ? applyResult(value) : applyResult;
    },
    save: async value => {
      calls.push("save:" + value);
      if (saveResult instanceof Error) throw saveResult;
      return saveResult;
    }
  };
}

test("快捷键切换先注册再保存，成功时返回保存后的配置", async () => {
  const h = host();
  assert.deepEqual(await changeGlobalShortcut(next, previous, h), { outcome: "saved", config: { globalShortcut: next } });
  assert.deepEqual(h.calls, ["apply:" + next, "save:" + next]);
});

test("新快捷键无效或被占用时系统保持原快捷键，不再保存", async () => {
  const h = host(false);
  assert.deepEqual(await changeGlobalShortcut(next, previous, h), { outcome: "rejected" });
  assert.deepEqual(h.calls, ["apply:" + next]);
});

test("系统已切换但配置保存失败时回滚到原快捷键", async () => {
  const h = host(true, new Error("保存失败"));
  assert.deepEqual(await changeGlobalShortcut(next, previous, h), { outcome: "save_failed", rolledBack: true });
  assert.deepEqual(h.calls, ["apply:" + next, "save:" + next, "apply:" + previous]);
});

test("回滚到原快捷键也失败时如实报告未回滚", async () => {
  const h = host(value => value === next, new Error("保存失败"));
  assert.deepEqual(await changeGlobalShortcut(next, previous, h), { outcome: "save_failed", rolledBack: false });
  assert.deepEqual(h.calls, ["apply:" + next, "save:" + next, "apply:" + previous]);
});

test("关闭快捷键后保存失败时同样回滚到原设置（原本就是关闭）", async () => {
  const h = host(true, new Error("保存失败"));
  assert.deepEqual(await changeGlobalShortcut("", "", h), { outcome: "save_failed", rolledBack: true });
  assert.deepEqual(h.calls, ["apply:", "save:", "apply:"]);
});
