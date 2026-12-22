import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  appShortcutErrorMap,
  hasAppShortcutErrors,
  shortcutDisplayParts,
  shortcutDisplayText
} from "../src/utils/appShortcuts.ts";
import {
  DEFAULT_APP_SHORTCUTS,
  shortcutFromEvent,
  shortcutMatchesEvent,
  shortcutsConflict
} from "../../src/shared/shortcuts.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("快捷键草稿按平台识别重复、保留组合和全局冲突", () => {
  const valid = appShortcutErrorMap({
    ...DEFAULT_APP_SHORTCUTS,
    searchSessions: "",
    findMessages: "Alt+M"
  }, "mac", "Alt+Space");
  assert.equal(hasAppShortcutErrors(valid), false);

  const duplicate = appShortcutErrorMap({
    ...DEFAULT_APP_SHORTCUTS,
    searchSessions: "Alt+K",
    newSession: "Option+K"
  }, "mac", "Alt+Space");
  assert.match(duplicate.searchSessions, /新建对话/u);
  assert.match(duplicate.newSession, /搜索会话/u);

  const globalConflict = appShortcutErrorMap({
    ...DEFAULT_APP_SHORTCUTS,
    searchSessions: "Alt+J"
  }, "win", "Alt+J");
  assert.match(globalConflict.searchSessions, /全局唤起/u);

  const reserved = appShortcutErrorMap({
    ...DEFAULT_APP_SHORTCUTS,
    findMessages: "CommandOrControl+V"
  }, "mac", "");
  assert.match(reserved.findMessages, /占用/u);
});

test("应用快捷键录制、匹配与平台键帽显示保持一致", () => {
  const macEvent = { key: "k", code: "KeyK", metaKey: true };
  assert.equal(shortcutFromEvent(macEvent, "mac"), "CommandOrControl+K");
  assert.equal(shortcutMatchesEvent("CommandOrControl+Shift+K",
    { ...macEvent, shiftKey: true }, "mac"), true);
  assert.equal(shortcutMatchesEvent("CommandOrControl+K",
    { key: "k", code: "KeyK", ctrlKey: true }, "mac"), false);
  assert.equal(shortcutsConflict("CommandOrControl+K", "Control+K", "win"), true);
  assert.equal(shortcutsConflict("CommandOrControl+K", "Control+K", "mac"), false);
  assert.deepEqual(shortcutDisplayParts("CommandOrControl+Shift+K", "mac"), ["⌘", "⇧", "K"]);
  assert.equal(shortcutDisplayText("Alt+Enter", "mac"), "⌥↵");
  assert.equal(shortcutDisplayText("Alt+Enter", "win"), "Alt+Enter");
});

test("设置中心新增独立快捷键页并迁移全局唤起设置", () => {
  const modal = read("../src/components/SettingsModal.tsx");
  const tab = read("../src/components/settings/ShortcutsTab.tsx");
  const preferences = read("../src/components/settings/ModelsSecurityTab.tsx");
  const types = read("../src/types/contract.ts");
  assert.match(types, /\| "shortcuts"/);
  assert.match(modal, /id: "shortcuts", label: "快捷键", icon: Keyboard/);
  assert.match(modal, /settingsTab === "shortcuts" && <ShortcutsTab/);
  assert.match(tab, /应用内快捷键/);
  assert.match(tab, /全局唤起快捷键/);
  assert.match(tab, /shortcutFromEvent/);
  assert.match(tab, /aria-pressed=\{recording\}/);
  assert.match(tab, /全部恢复默认/);
  assert.match(tab, /与「.*」使用了相同快捷键/);
  assert.match(tab, /getModifierState: \(modifier\) =>/);
  assert.match(tab, /if \(!editedIds\.has\(id\)\) resolved\[id\] = appShortcuts\[id\]/);
  assert.match(tab, /editedIds\.has\(id\) && effectiveDraft\[id\] !== appShortcuts\[id\]/);
  assert.match(tab, /globalEdited \? globalDraft : savedGlobalShortcut/);
  assert.doesNotMatch(preferences, /handleSaveShortcut|全局唤起快捷键/);
});

test("主应用与侧栏、消息查找、聊天输入框均读取动态快捷键配置", () => {
  const app = read("../src/App.tsx");
  const sidebar = read("../src/components/Sidebar.tsx");
  const finder = read("../src/components/MessageFinder.tsx");
  const chat = read("../src/components/ChatStage.tsx");
  assert.match(app, /shortcutMatchesEvent\(appShortcuts\.searchSessions/);
  assert.match(app, /shortcutMatchesEvent\(appShortcuts\.findMessages/);
  assert.match(app, /shortcutMatchesEvent\(appShortcuts\.newSession/);
  assert.doesNotMatch(app, /key === "k"|key === "f"|key === "n"/);
  assert.match(sidebar, /shortcutDisplayText\(appShortcuts\.newSession/);
  assert.match(sidebar, /shortcutDisplayText\(appShortcuts\.searchSessions/);
  assert.doesNotMatch(sidebar, /const modifier = osStyle/);
  assert.match(finder, /shortcutLabel\?: string/);
  assert.match(chat, /shortcutMatchesEvent\(appShortcuts\.guideTurn/);
  assert.match(chat, /shortcutDisplayText\(appShortcuts\.guideTurn/);
  assert.match(chat, /!e\.altKey && !e\.ctrlKey && !e\.metaKey/);
  assert.doesNotMatch(chat, /Alt \+ Enter|Alt\+Enter|⌥↵/);
});

test("快捷键设置样式覆盖录制态、冲突提示、窄屏与减弱动效", () => {
  const css = read("../src/styles/app.css");
  assert.match(css, /\.shortcut-recorder\[aria-pressed="true"\]/);
  assert.match(css, /\.shortcut-conflict/);
  assert.match(css, /\.shortcut-keycaps kbd/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.shortcut-row/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.shortcut-recorder/);
});
