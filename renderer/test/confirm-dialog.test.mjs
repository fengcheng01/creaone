/**
 * 统一确认弹窗回归防护：会话删除不再使用原生 window.confirm，上下文压缩需二次确认。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");

test("会话删除与应用内压缩均使用统一确认弹窗，避免原生弹窗突兀与误触", () => {
  const dialog = read("src/components/ConfirmDialog.tsx");
  const sidebar = read("src/components/Sidebar.tsx");
  const chatStage = read("src/components/ChatStage.tsx");
  const css = read("src/styles/app.css");

  assert.match(dialog, /showModal\(\)/u);
  assert.match(dialog, /role="alertdialog"/u);
  assert.match(sidebar, /<ConfirmDialog/u);
  assert.ok(!sidebar.includes("window.confirm"), "会话删除不应再使用原生 window.confirm");
  assert.match(chatStage, /setCompactConfirmOpen\(true\)/u);
  assert.ok(
    !/onClick=\{\(\) => void compactCurrentSession\(\)\}/u.test(chatStage),
    "点击上下文胶囊不应直接压缩会话"
  );
  assert.match(chatStage, /<ConfirmDialog[\s\S]*?compactCurrentSession\(\)/u);
  assert.match(css, /\.confirm-dialog::backdrop/u);
});
