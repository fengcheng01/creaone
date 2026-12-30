import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const stylesDir = resolve(import.meta.dirname, "../src/styles");
const readStyle = name => readFileSync(join(stylesDir, name), "utf8");
const readSrc = rel => readFileSync(resolve(import.meta.dirname, "../src", rel), "utf8");

test("全局 motion tokens 完备且与 90-120 / 110-150 / 150-180 / 180-220ms 阶梯一致", () => {
  const tokens = readStyle("tokens.css");
  for (const token of [
    "--ease-standard:",
    "--ease-exit:",
    "--ease-press:",
    "--motion-fast: 100ms;",
    "--motion-status: 130ms;",
    "--motion-menu: 165ms;",
    "--motion-panel: 210ms;",
    "--motion-shift-view: 3px;",
  ]) {
    assert.ok(tokens.includes(token), `tokens.css 缺少动效令牌：${token}`);
  }
});

test("全部样式表禁止使用 transition: all 反模式", () => {
  const files = readdirSync(stylesDir).filter(name => name.endsWith(".css"));
  const hits = [];
  for (const file of files) {
    const content = readStyle(file).replace(/\/\*[\s\S]*?\*\//gu, "");
    const lines = content.split("\n");
    lines.forEach((line, idx) => {
      if (/transition\s*:\s*all\b/iu.test(line)) {
        hits.push(`${file}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, [], `发现残留 transition: all：\n${hits.join("\n")}`);
});

test("motion.css 在最后加载，提供双重 reduced-motion 保护且弹窗遮罩无 backdrop-filter", () => {
  const mainTsx = readSrc("main.tsx");
  assert.match(mainTsx, /workbench-slim\.css";\s*import "\.\/styles\/motion\.css";/u);

  const motion = readStyle("motion.css");
  assert.match(motion, /html\[data-reduced-motion="on"\]/u);
  assert.match(motion, /@media \(prefers-reduced-motion: reduce\)/u);
  assert.match(motion, /crea-view-enter/u);
  assert.match(motion, /crea-menu-up/u);
  assert.match(motion, /crea-dialog-enter/u);
  assert.match(motion, /crea-status-swap/u);
  assert.doesNotMatch(motion, /backdrop-filter/u);

  const app = readStyle("app.css");
  for (const selector of [".modal-backdrop {", ".settings-dialog::backdrop {", ".confirm-dialog::backdrop {"]) {
    const start = app.indexOf(selector);
    assert.ok(start >= 0, `未找到 ${selector}`);
    const block = app.slice(start, app.indexOf("}", start) + 1);
    assert.doesNotMatch(block, /backdrop-filter/u, `${selector} 不应使用 backdrop-filter`);
  }
});

test("顶栏滑动指示器、页面微过渡、锚点方向感知与任务状态微过渡已接入", () => {
  const titleBar = readSrc("components/TitleBar.tsx");
  assert.match(titleBar, /titlebar-view-indicator/u);
  assert.match(titleBar, /ResizeObserver/u);
  assert.match(titleBar, /mainView === "studio"\s*\?\s*\(dagStudioOpen \? "dag" : "orchestrator"\)\s*:\s*null/u);
  assert.match(titleBar, /data-visible=\{activeViewKey !== null \? "true" : "false"\}/u);
  assert.match(titleBar, /is-hidden/u);

  const appTsx = readSrc("App.tsx");
  assert.match(appTsx, /data-view-transition/u);
  assert.doesNotMatch(appTsx, /data-view-transition=""[^>]*display:\s*"contents"/u);

  const chatStage = readSrc("components/ChatStage.tsx");
  assert.match(chatStage, /className=\{`main-stage \$\{welcome \? "welcome" : ""\}`\} data-view-transition=""/u);
  assert.match(chatStage, /useAnimatedPresence\(plusPopoverOpen/u);
  assert.match(chatStage, /useAnimatedPresence\(permPopoverOpen/u);
  assert.match(chatStage, /useAnimatedPresence\(moreMenuOpen/u);
  assert.match(chatStage, /useAnimatedPresence\(desktopPopoverOpen && desktopPillModel\.visible/u);

  const studio = readSrc("components/studio/OrchestratorStudio.tsx");
  assert.match(studio, /className="studio-root"[^>]*data-view-transition=""/u);

  const modelPop = readSrc("components/ComposerModelPopover.tsx");
  assert.match(modelPop, /data-placement=\{placement\}/u);
  assert.match(modelPop, /visualViewport\?\.addEventListener\("resize"/u);
  assert.match(modelPop, /useAnimatedPresence\(open/u);
  assert.match(modelPop, /\{\.\.\.presence\.props\}/u);

  const selectTsx = readSrc("components/ui/Select.tsx");
  assert.match(selectTsx, /useAnimatedPresence\(open/u);
  assert.match(selectTsx, /\{\.\.\.menuPresence\.props\}/u);

  const cardsTsx = readSrc("components/chat/ChatMessageCards.tsx");
  assert.match(cardsTsx, /useAnimatedPresence\(detailOpen/u);
  assert.match(cardsTsx, /\{\.\.\.detailPresence\.props\}/u);

  const motionCss = readStyle("motion.css");
  assert.match(motionCss, /animation:\s*crea-view-enter 190ms var\(--ease-standard\) backwards;/u);
  assert.match(motionCss, /\[data-state="closing"\]/u);
  assert.match(motionCss, /pointer-events:\s*none\s*!important;/u);
  assert.match(motionCss, /@keyframes crea-select-top-enter[\s\S]*translateY\(-100%\)/u);
  assert.match(motionCss, /@keyframes crea-select-top-exit[\s\S]*translateY\(-100%\)/u);
  assert.match(motionCss, /\.crea-select-menu\.is-top\s*\{[\s\S]*animation:\s*crea-select-top-enter/u);
  assert.match(motionCss, /\.titlebar \.titlebar-view-indicator\.is-hidden/u);

  const presenceHook = readSrc("hooks/useAnimatedPresence.ts");
  assert.match(presenceHook, /isReducedMotionPreferred/u);
  assert.match(presenceHook, /prefers-reduced-motion: reduce/u);
  assert.match(presenceHook, /setPrevOpen/u);
  assert.match(presenceHook, /inert:\s*true/u);
  assert.match(presenceHook, /clearTimeout/u);

  const turnActivity = readSrc("components/chat/TurnActivity.tsx");
  assert.match(turnActivity, /className="turn-status-swap"/u);
});
