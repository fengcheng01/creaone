import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildFallbackHtmlPreview,
  computeHtmlViewportLayout,
  HTML_PREVIEW_CSP,
  summarizeHtmlPreviewNotices,
} from "../src/utils/staticHtml.ts";

test("computeHtmlViewportLayout 正确计算适应窗口与原始比例布局", () => {
  // 窄右栏适应桌面设计稿：等比缩小至 33% 并补偿 frameHeight
  const fitNarrow = computeHtmlViewportLayout(420, 600, 1280, "fit");
  assert.equal(fitNarrow.scaled, true);
  assert.equal(fitNarrow.frameWidth, 1280);
  assert.equal(fitNarrow.percent, 33);
  assert.equal(fitNarrow.scrollableX, false);
  assert.equal(Math.round(fitNarrow.frameHeight * fitNarrow.scale), 600);

  // 窄右栏原始比例 1:1：保持与适应模式一致的设计视口宽度，避免响应式重排
  const actualNarrow = computeHtmlViewportLayout(420, 600, 1280, "actual");
  assert.equal(actualNarrow.scaled, false);
  assert.equal(actualNarrow.scale, 1);
  assert.equal(actualNarrow.percent, 100);
  assert.equal(actualNarrow.frameWidth, 1280);
  assert.equal(actualNarrow.frameHeight, 600);
  assert.equal(actualNarrow.scrollableX, true);

  // 极窄容器不低于 25% 下限，且超出部分允许横向滚动
  const fitTiny = computeHtmlViewportLayout(120, 500, 1280, "fit");
  assert.equal(fitTiny.scale, 0.25);
  assert.equal(fitTiny.percent, 25);
  assert.equal(fitTiny.scrollableX, true);

  // 宽屏或全屏不强行放大，两个模式均铺满容器
  const fitWide = computeHtmlViewportLayout(1400, 800, 1200, "fit");
  assert.equal(fitWide.scaled, false);
  assert.equal(fitWide.scale, 1);
  assert.equal(fitWide.percent, 100);
  assert.equal(fitWide.frameWidth, 1400);
  assert.equal(fitWide.scrollableX, false);

  const actualWide = computeHtmlViewportLayout(1400, 800, 1200, "actual");
  assert.equal(actualWide.scaled, false);
  assert.equal(actualWide.scale, 1);
  assert.equal(actualWide.frameWidth, 1400);
  assert.equal(actualWide.scrollableX, false);
});

test("buildFallbackHtmlPreview 拦截脚本、外网与危险属性并保留安全样式与 SVG", () => {
  const preview = buildFallbackHtmlPreview(
    '<html><head><link rel="stylesheet" href="https://example.invalid/a.css"><style>.card{border-radius:12px;background:#112;}</style></head>' +
    '<body><div class="card" onclick="alert(1)">Hello</div><script>evil()</script><iframe src="https://example.invalid/"></iframe><img src="https://example.invalid/x.png"><canvas></canvas></body></html>'
  );
  assert.equal(preview.status, "ready");
  assert.ok(preview.srcdoc);
  assert.ok(preview.srcdoc.includes(HTML_PREVIEW_CSP));
  assert.match(preview.srcdoc, /border-radius:12px/u);
  assert.equal(preview.srcdoc.includes("<script"), false);
  assert.equal(preview.srcdoc.includes("<iframe"), false);
  assert.equal(preview.srcdoc.includes("onclick"), false);
  assert.equal(preview.srcdoc.includes("https://example.invalid"), false);
  assert.equal(preview.summary.blockedScripts, 1);
  assert.equal(preview.summary.strippedEventHandlers, 1);
  assert.equal(preview.summary.blockedEmbeds, 1);
  assert.equal(preview.summary.hasCanvas, true);
  assert.ok(preview.summary.blockedExternal.length >= 2);
});

test("summarizeHtmlPreviewNotices 生成脚本、外网与外部单文件授权提示", () => {
  const preview = buildFallbackHtmlPreview(
    '<html><body><script>1</script><div id="app"></div><img src="./local.png"><img src="https://example.invalid/a.png"></body></html>'
  );
  const summary = summarizeHtmlPreviewNotices(preview, true);
  assert.equal(summary.hasWarnings, true);
  assert.match(summary.headline, /已拦截 1 处脚本/u);
  assert.ok(summary.items.some(item => item.key === "script-only"));
  assert.ok(summary.items.some(item => item.key === "unauthorized" && item.label.includes("仅授权此 HTML 文件本身")));
  assert.ok(summary.items.some(item => item.key === "external"));
});

test("FilePreview 与 StaticHtmlPreview 保持隔离沙箱、key 与防重复 showModal 契约", () => {
  const preview = readFileSync(new URL("../src/components/FilePreview.tsx", import.meta.url), "utf8");
  const html = readFileSync(new URL("../src/components/StaticHtmlPreview.tsx", import.meta.url), "utf8");
  assert.match(preview, /<StaticHtmlPreview\s+key=\{path\}/u);
  assert.match(html, /useEffect\(\(\)\s*=>\s*\{\s*if\s*\(located\)\s*setSource\(true\);/u);
  assert.match(html, /if\s*\(!dialog\.current\?\.open\)\s*\{/u);
  const iframeMatch = /<iframe\b[\s\S]*?\/>/u.exec(html);
  assert.ok(iframeMatch, "应存在隔离 iframe");
  assert.match(iframeMatch[0], /sandbox=""/u);
  assert.equal(/allow-scripts|allow-same-origin/u.test(iframeMatch[0]), false);
  assert.match(iframeMatch[0], /referrerPolicy="no-referrer"/u);
  assert.match(html, /is-scrollable-x/u);
  assert.match(iframeMatch[0], /layout\.scrollableX[\s\S]*width:\s*`\$\{layout\.frameWidth\}px`/u);
});
