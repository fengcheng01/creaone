import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

// P1-7：青绿为正式品牌色，全部语义 token 只在 tokens.css 定义（浅/深两主题齐全），
// 组件样式只消费 var()；组件局部变量（--dag-*/--ux-*/--studio-* 与布局宽度）不在此列。
const stylesDir = new URL("../src/styles/", import.meta.url);
const read = name => readFileSync(new URL(name, stylesDir), "utf8");

const SEMANTIC = [
  "--bg-shell", "--bg-panel", "--bg-elevated", "--bg-muted", "--bg-selected",
  "--bg-hover", "--chart-fill", "--chart-bar",
  "--border-hairline", "--border-strong",
  "--text-primary", "--text-secondary", "--text-muted",
  "--accent", "--accent-hover", "--accent-soft",
  "--green", "--green-soft", "--amber", "--amber-soft", "--red", "--red-soft",
  "--on-accent", "--on-green", "--on-red",
  "--shadow-sm", "--shadow-md", "--shadow-lg",
];

function themeBlock(css, selector) {
  const start = css.indexOf(selector);
  assert.notEqual(start, -1, `missing ${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("\n}", open);
  const vars = {};
  for (const m of css.slice(open, close).matchAll(/(--[a-z-]+)\s*:\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  return vars;
}

const tokens = read("tokens.css");
const light = themeBlock(tokens, ":root {");
const dark = themeBlock(tokens, 'html[data-theme="dark"] {');

test("P1-7 语义 token 浅/深两主题在 tokens.css 齐全且为青绿品牌色", () => {
  for (const name of SEMANTIC) {
    assert.ok(light[name], `light missing ${name}`);
    assert.ok(dark[name], `dark missing ${name}`);
  }
  // 与迁移前 workbench-slim 覆盖层视觉一致的既有青绿值
  assert.equal(light["--accent"], "#087866");
  assert.equal(light["--bg-shell"], "#f6f7f7");
  assert.equal(dark["--accent"], "#66d6bb");
  assert.equal(dark["--bg-shell"], "#15181b");
  // 旧蓝色板不得残留在 tokens.css
  assert.doesNotMatch(tokens, /#3454c5|#88a5ff|52, 84, 197|136, 165, 255/);
  assert.doesNotMatch(tokens, /--[a-z]+-\*\//);
});

test("P1-7 语义 token 不在 tokens.css 之外定义（无覆盖层）", () => {
  for (const file of readdirSync(stylesDir).filter(f => f.endsWith(".css") && f !== "tokens.css")) {
    const css = read(file);
    for (const m of css.matchAll(/(--[a-z-]+)\s*:/g)) {
      assert.ok(!SEMANTIC.includes(m[1]), `${file} redefines ${m[1]}`);
    }
    assert.doesNotMatch(css, /52, 84, 197|126, 154, 255/, `${file} hardcodes old blue accent`);
    // 注释里写 --dag-*/ 会提前闭合注释并吞掉后续规则（实测 :root 失效）
    assert.doesNotMatch(css, /--[a-z]+-\*\//, `${file} comment closes early`);
  }
});

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("P1-7 关键前景/背景对比度 ≥ 4.5（WCAG AA 正文）", () => {
  for (const [theme, vars] of [["light", light], ["dark", dark]]) {
    const pairs = [
      ["--text-primary", "--bg-panel"], ["--text-secondary", "--bg-panel"],
      ["--text-muted", "--bg-panel"], ["--text-muted", "--bg-shell"],
      ["--accent", "--bg-panel"], ["--accent", "--accent-soft"],
      ["--accent-hover", "--accent-soft"],
      ["--on-accent", "--accent"], ["--on-accent", "--accent-hover"],
      ["--green", "--bg-panel"], ["--amber", "--bg-panel"], ["--red", "--bg-panel"],
      ["--on-green", "--green"], ["--on-red", "--red"],
    ];
    for (const [fg, bg] of pairs) {
      assert.ok(contrast(vars[fg], vars[bg]) >= 4.5,
        `${theme} ${fg} on ${bg} = ${contrast(vars[fg], vars[bg]).toFixed(2)}`);
    }
  }
});

test("P1-7 正常路径守卫：自定义外观字体通道 token 仍在 tokens.css", () => {
  for (const name of ["--ui-font-family", "--content-font-family", "--code-font-family",
    "--ui-font-size", "--content-font-size", "--code-font-size", "--system-sans", "--system-mono"]) {
    assert.ok(light[name], `missing font token ${name}`);
  }
});
