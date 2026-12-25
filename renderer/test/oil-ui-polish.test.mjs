import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("设置中心使用原生模态对话框管理焦点", () => {
  const source = read("../src/components/SettingsModal.tsx");
  assert.match(source, /useRef<HTMLDialogElement>/);
  assert.match(source, /dialog\.showModal\(\)/);
  assert.match(source, /dialog\.close\(\)/);
  assert.match(source, /returnFocusRef\.current\?\.isConnected/);
  assert.match(source, /<dialog[\s\S]*aria-labelledby="settings-title"/);
  assert.match(source, /onCancel=/);
  assert.doesNotMatch(source, /className="modal-backdrop"/);
});

test("输入控件有清晰键盘焦点，弹窗在窄视口内可滚动", () => {
  const css = read("../src/styles/app.css");
  assert.match(css, /:where\(input, select, textarea\):focus-visible/);
  assert.match(css, /\.form-input:focus-visible/);
  assert.match(css, /\.settings-dialog\[open\]/);
  assert.match(css, /\.dialog-card\s*\{[\s\S]*max-height:\s*calc\(100dvh - 40px\)/);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*\.modal-shell/);
});

test("两套主题的辅助文字在主要表面上均满足 4.5:1 对比度", () => {
  const tokens = read("../src/styles/tokens.css");
  for (const theme of [":root", 'html[data-theme="dark"]']) {
    const block = tokens.split(theme + " {")[1].split("}")[0];
    const luminance = name => {
      const hex = block.split("--" + name + ": #")[1].split(";")[0];
      assert.match(hex, /^[a-f0-9]{6}$/i);
      const [r, g, b] = hex.match(/../g).map(pair => {
        const v = parseInt(pair, 16) / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const text = luminance("text-muted");
    for (const surface of ["bg-shell", "bg-panel", "bg-elevated", "bg-muted"]) {
      const bg = luminance(surface);
      assert.ok((Math.max(text, bg) + 0.05) / (Math.min(text, bg) + 0.05) >= 4.5, theme + " " + surface);
    }
  }
});

test("Toast 在原生模态对话框打开时进入 top layer", () => {
  const source = read("../src/components/ToastContainer.tsx");
  const css = read("../src/styles/lucian-uxui.css");
  assert.match(source, /popover="manual"/);
  assert.match(source, /root\.showPopover\(\)/);
  assert.match(css, /\.u435\[popover\]/);
});
