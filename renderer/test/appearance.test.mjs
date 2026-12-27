import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import {
  DEFAULT_APPEARANCE_SETTINGS as defaults, INHERIT_UI_FONT, SYSTEM_MONO_FONT, SYSTEM_UI_FONT,
  activeProfile, buildFontFamilyCss, clampFontSize, normalizeAppearance,
  fontWeightValue, normalizeFontWeight, resolveFontAvailability, toggleSeparateLightDark, updateProfile
} from "../../common/appearance.ts";
import { FONT_ROW_HEIGHT, fontLabel, fontPickerBounds, fontRows, fontWeightOptions, visibleFontRange } from "../src/utils/fontPicker.ts";

test("旧主题迁移、损坏设置归一化与 0.5px 步进", () => {
  assert.equal(normalizeAppearance(null, "dark").themePreference, "dark");
  assert.equal(normalizeAppearance(null).themePreference, "system");
  assert.deepEqual(normalizeAppearance({ version: 1, shared: {
    uiFontWeight: "toString", contentFontSize: null, codeFontFamily: '";color:red;'
  } }), defaults);
  for (const [raw, value] of [[13.5, 13.5], ["13.7", 13.5], [99, 18], [5, 12], ["bad", 13.5], ["", 13.5]]) {
    assert.equal(clampFontSize("ui", raw).value, value);
  }
  assert.equal(clampFontSize("content", 24).value, 22);
  assert.equal(clampFontSize("code", 8).value, 10);
});

test("深浅分设仅首次克隆，关闭、修改统一配置、保存并重开仍保留 16 / 22", () => {
  let state = updateProfile(defaults, "light", { contentFontSize: 16 });
  state = toggleSeparateLightDark(state, "light", true);
  assert.notEqual(state.byTheme.light, state.byTheme.dark);
  state = updateProfile(state, "dark", { contentFontSize: 22 });
  state = toggleSeparateLightDark(state, "dark", false);
  assert.equal(activeProfile(state, "light").contentFontSize, 22);
  state = updateProfile(state, "light", { contentFontSize: 18 });
  state = toggleSeparateLightDark(normalizeAppearance(JSON.parse(JSON.stringify(state))), "light", true);
  assert.equal(activeProfile(state, "light").contentFontSize, 16);
  assert.equal(activeProfile(state, "dark").contentFontSize, 22);
  assert.equal(defaults.separateInitialized, false);
});

test("字体状态区分未读取和真实缺失，字体家族安全回退", () => {
  for (const name of [SYSTEM_UI_FONT, INHERIT_UI_FONT, SYSTEM_MONO_FONT]) {
    assert.equal(resolveFontAvailability(name, null), "installed");
  }
  const installed = new Set(["menlo"]);
  assert.equal(resolveFontAvailability("Not A Real Font", null), "unknown");
  assert.equal(resolveFontAvailability("Not A Real Font", installed), "missing");
  assert.equal(resolveFontAvailability("Menlo", installed), "installed");
  assert.equal(buildFontFamilyCss(INHERIT_UI_FONT, "content"), "var(--ui-font-family)");
  assert.equal(buildFontFamilyCss("Menlo", "code"), '"Menlo", var(--system-mono)');
  assert.equal(buildFontFamilyCss('x";background:url(test)', "ui"), "var(--system-sans)");
});

test("内容可独立使用系统字体，统一与深浅配置重载后保持各自选项", () => {
  const choices = fontRows("content", null, false, "").slice(0, 2);
  assert.deepEqual(choices.map(item => item.family), [INHERIT_UI_FONT, SYSTEM_UI_FONT]);
  assert.deepEqual(choices.map(item => fontLabel(item.family)), ["与界面字体相同", "系统"]);
  assert.equal(fontRows("content", [], false, "系统")[0].family, SYSTEM_UI_FONT);
  const shared = updateProfile(defaults, "light", { uiFontFamily: "Georgia", contentFontFamily: SYSTEM_UI_FONT });
  const split = toggleSeparateLightDark(shared, "light", true);
  const state = updateProfile(split, "dark", { contentFontFamily: INHERIT_UI_FONT });
  const saved = normalizeAppearance(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(saved, state);
  assert.equal(buildFontFamilyCss(saved.byTheme.light.contentFontFamily, "content"), "var(--system-sans)");
  assert.equal(buildFontFamilyCss(saved.byTheme.dark.contentFontFamily, "content"), "var(--ui-font-family)");
  for (const invalid of [SYSTEM_MONO_FONT, "__invalid__"]) {
    const bad = { uiFontFamily: INHERIT_UI_FONT, contentFontFamily: invalid, codeFontFamily: SYSTEM_UI_FONT };
    assert.deepEqual(normalizeAppearance({ version: 1, shared: bad }).shared, defaults.shared);
  }
});

test("字重按真实家族分组，跟随界面的正文沿用其家族但独立设置字重", () => {
  const fonts = [
    { family: "Georgia", monospace: false, weights: [700, 400, 400] },
    { family: "Menlo", monospace: true, weights: [400, 550, 600] }
  ];
  const profile = { ...defaults.shared, uiFontFamily: "georgia", contentFontWeight: "semibold",
    codeFontFamily: "Menlo", codeFontWeight: 550 };
  const ui = fontWeightOptions(profile, "ui", fonts);
  assert.deepEqual(ui.native, [400, 700]);
  assert.deepEqual(ui.other, [300, 500, 600]);
  assert.equal(ui.fallback, false);
  const content = fontWeightOptions(profile, "content", fonts);
  assert.deepEqual(content.native, ui.native);
  assert.equal(content.selected, 600);
  assert.equal(content.fallback, true);
  assert.match(content.group, /匹配或合成/);
  const code = fontWeightOptions(profile, "code", fonts);
  assert.deepEqual(code.native, [400, 550, 600]);
  assert.equal(code.fallback, false);
  assert.deepEqual(fontWeightOptions({ ...profile, contentFontFamily: SYSTEM_UI_FONT }, "content", fonts).native, []);
  assert.equal(fontWeightOptions(profile, "content", fonts.map(f => ({ ...f, weights: [600] }))).fallback, false);
});

test("未扫描、空字重和回退字体不误报合成，额外字重重载后仍可见", () => {
  const profile = { ...defaults.shared, contentFontFamily: "Example", contentFontWeight: 750 };
  const saved = normalizeAppearance({ version: 1, shared: profile }).shared;
  assert.equal(fontWeightValue(saved.contentFontWeight), 750);
  for (const fonts of [null, [], [{ family: "Example", weights: [] }]]) {
    const options = fontWeightOptions(saved, "content", fonts);
    assert.deepEqual(options.native, []);
    assert.ok(options.other.includes(750));
    assert.equal(options.fallback, false);
    assert.doesNotMatch(options.group, /合成/);
  }
  assert.equal(normalizeFontWeight(600), "semibold");
  assert.equal(normalizeFontWeight("medium"), "medium");
  for (const bad of [NaN, -1, 0, 10.5, 1001, "constructor"]) assert.equal(normalizeFontWeight(bad), "regular");
});

test("768×488 上下边界与小空间回退都保留完整工具栏", () => {
  for (const height of [488, 384]) {
    for (const top of [0, 80, 176, 225, height - 34]) {
      const bounds = fontPickerBounds({ top, bottom: top + 34, right: 768 }, 768, height);
      assert.ok(bounds.top >= 8 && bounds.top + bounds.maxHeight <= height - 8);
      assert.ok(bounds.left >= 8 && bounds.left + bounds.width <= 760);
      assert.ok(bounds.maxHeight >= 200 && bounds.maxHeight <= 360);
    }
  }
});

test("250 项目录虚拟滚动到底、搜索与代码等宽筛选", () => {
  const fonts = Array.from({ length: 250 }, (_, i) => ({ family: "字体 " + (i + 1), monospace: i % 2 === 0, weights: [400] }));
  const rows = fontRows("code", fonts, false, "");
  const { start, end } = visibleFontRange(rows.length * FONT_ROW_HEIGHT - 224, rows.length);
  assert.ok(end - start <= 25);
  assert.equal(rows.slice(start, end).at(-1).family, "字体 250");
  assert.equal(fontRows("code", fonts, true, "字体 250").length, 0);
  assert.equal(fontRows("code", fonts, false, "字体 250").at(-1).family, "字体 250");
  assert.equal(fontRows("code", fonts, true, "").filter(row => row.family?.startsWith("字体 ")).length, 125);
});

test("组件样式必须通过排版变量设置字号", () => {
  const components = new URL("../src/components/", import.meta.url);
  for (const file of readdirSync(components, { recursive: true }).filter(file => file.endsWith(".tsx"))) {
    assert.doesNotMatch(readFileSync(new URL(file.replaceAll("\\", "/"), components), "utf8"),
      /\bfontSize\s*:\s*["']?\d/u, file);
  }
});

test("首屏按实时系统主题、分设字号和动态效果渲染，显式偏好优先", async t => {
  const dark = { matches: true };
  const motion = { matches: true };
  const root = { dataset: {}, style: { setProperty(key, value) { this[key] = value; } } };
  const state = updateProfile(toggleSeparateLightDark(defaults, "dark", true), "dark", {
    uiFontSize: 17.5, codeFontFamily: "Menlo", contentFontWeight: "medium"
  });
  const storage = new Map([["creaone.appearance.v1", JSON.stringify(state)], ["creaone.theme", "light"]]);
  for (const [name, value] of Object.entries({
    window: { matchMedia: query => query.includes("color-scheme") ? dark : motion },
    document: { documentElement: root },
    localStorage: { getItem: key => storage.get(key) }
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const { applyAppearance, readAppearance, resolveAppearance } = await import("../src/utils/appearance.ts");
  const current = readAppearance();
  const { theme, reducedMotion } = resolveAppearance(current, dark.matches, motion.matches);
  applyAppearance(current, theme, reducedMotion);
  assert.deepEqual(root.dataset, { theme: "dark", reducedMotion: "on" });
  assert.equal(root.style.backgroundColor, "#101010");
  assert.equal(root.style["--ui-font-size"], "17.5px");
  assert.equal(root.style["--code-font-family"], '"Menlo", var(--system-mono)');
  assert.equal(root.style["--content-font-weight"], "500");
  assert.deepEqual(resolveAppearance({ ...current, themePreference: "light", reducedMotion: "off" }, true, true),
    { theme: "light", reducedMotion: false });
  assert.deepEqual(resolveAppearance({ ...current, reducedMotion: "on" }, false, false),
    { theme: "light", reducedMotion: true });
});

test("圆桌样式表完整接入统一字体变量，不保留硬编码 px 字号", () => {
  const css = readFileSync(new URL("../src/styles/bot-roundtable.css", import.meta.url), "utf8");
  const hardCoded = css.match(/font-size\s*:\s*\d+(?:\.\d+)?px\s*;/gu) ?? [];
  assert.deepEqual(hardCoded, [], `bot-roundtable.css 不应保留硬编码 px 字号：${hardCoded.join(", ")}`);
  const ruleFor = (selector, source = css) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const match = source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "u"));
    assert.ok(match, `未找到选择器 ${selector}`);
    return match[1];
  };
  assert.match(ruleFor(".rt-stage-title"), /font-size\s*:\s*calc\(var\(--ui-font-size\)/u);
  assert.match(ruleFor(".rt-user-bubble"), /font-family\s*:\s*var\(--content-font-family\)/u);
  assert.match(ruleFor(".rt-user-bubble"), /font-size\s*:\s*var\(--content-font-size\)/u);
  assert.match(ruleFor(".rt-turn-summary"), /font-family\s*:\s*var\(--content-font-family\)/u);
  assert.match(ruleFor(".rt-turn-summary"), /--content-font-size/u);
  assert.match(ruleFor(".rt-composer-box textarea"), /font-family\s*:\s*var\(--content-font-family\)/u);
  assert.match(ruleFor(".rt-composer-box textarea"), /font-size\s*:\s*var\(--content-font-size\)/u);
  assert.match(ruleFor(".rt-md"), /font-family\s*:\s*var\(--content-font-family\)/u);
  assert.match(ruleFor(".rt-md"), /font-size\s*:\s*var\(--content-font-size\)/u);
  const narrowMedia = css.match(/@media\s*\(max-width:\s*860px\),\s*\(max-height:\s*620px\)\s*\{([\s\S]*?)\n\}/u);
  assert.ok(narrowMedia, "未找到窄窗媒体查询");
  assert.match(ruleFor(".rt-composer-box textarea", narrowMedia[1]), /--content-font-size/u);
});

test("字体搜索框等容器统一使用 focus-within 高亮且 Bot 身份栏无竖排冲突规则", () => {
  const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
  const appearanceCss = read("../src/styles/appearance.css");
  const projectControlCss = read("../src/styles/project-control.css");
  const roundtableCss = read("../src/styles/bot-roundtable.css");

  assert.match(
    appearanceCss,
    /\.ap-font-toolbar label:focus-within[\s\S]*?border-color:\s*var\(--accent\);[\s\S]*?box-shadow:\s*0 0 0 2px var\(--accent-soft\);/u,
  );
  assert.match(
    appearanceCss,
    /\.ap-font-toolbar input:focus-visible\s*\{[^}]*outline:\s*none;/u,
  );
  assert.doesNotMatch(projectControlCss, /\.bot-chat-identity\s*>\s*div\b/u);
  assert.doesNotMatch(projectControlCss, /\.bot-chat-identity\b/u);
  assert.match(
    roundtableCss,
    /\.bot-chat-identity-actions\s*\{[^}]*flex-direction:\s*row;[^}]*flex:\s*none;/u,
  );
  assert.match(
    roundtableCss,
    /\.rt-search:focus-within\s*\{[^}]*border-color:\s*var\(--accent\);[^}]*box-shadow:\s*0 0 0 2px var\(--accent-soft\);/u,
  );
  assert.match(
    projectControlCss,
    /\.pc-search:focus-within\s*\{[^}]*border-color:\s*var\(--accent\);[^}]*box-shadow:\s*0 0 0 2px var\(--accent-soft\);/u,
  );
});
