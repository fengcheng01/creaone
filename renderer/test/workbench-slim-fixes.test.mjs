/**
 * 审查阻塞项回归测试（P1-1、P1-2、P2-1、P2-2）：
 * 1. P1-1：已有普通供应商、Magpie 在线但尚未同步时，仍保留独立精简 Magpie 探测/同步入口；
 * 2. P1-2：模型选择弹层在 768×488、560×400 等矮窗下绝不越界裁切底部推理强度与管理入口；
 * 3. P2-1：供应商搜索与右侧详情严格联动，零匹配时展示空状态与清空搜索按钮；
 * 4. P2-2：SettingsModal 恢复 is-harness-settings 布局类且仍保持统一窗口尺寸。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { computeModelPopoverLayout } from "../src/utils/modelPopoverLayout.ts";
import { resolveModelOptionMeta } from "../src/utils/telemetry.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function assertInsideViewport(layout, viewportWidth, viewportHeight, edgeMargin = 8) {
  assert.ok(layout.left >= edgeMargin, `left=${layout.left} 越过左边界`);
  assert.ok(layout.top >= edgeMargin, `top=${layout.top} 越过上边界`);
  assert.ok(
    layout.left + layout.width <= viewportWidth - edgeMargin,
    `right=${layout.left + layout.width} 越过右边界 ${viewportWidth - edgeMargin}`
  );
  assert.ok(
    layout.top + layout.height <= viewportHeight - edgeMargin,
    `bottom=${layout.top + layout.height} 越过下边界 ${viewportHeight - edgeMargin}`
  );
}

test("P1-2: 模型选择弹层在 768×488、560×400、500×320 等矮窗与常规窗口下均严格约束在视口内", () => {
  // 1. 常规桌面 1280×800（底部输入框）
  const wideBottom = computeModelPopoverLayout({
    anchorRect: { top: 710, bottom: 740, left: 320, right: 520 },
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assertInsideViewport(wideBottom, 1280, 800);
  assert.equal(wideBottom.isCentered, false);
  assert.equal(wideBottom.isNarrow, false);

  // 2. 768×488（实测裁切场景：欢迎页居中偏下输入框）
  const shortWelcome = computeModelPopoverLayout({
    anchorRect: { top: 270, bottom: 300, left: 120, right: 320 },
    viewportWidth: 768,
    viewportHeight: 488,
  });
  assertInsideViewport(shortWelcome, 768, 488);
  assert.equal(shortWelcome.isCentered, true);

  // 3. 768×488（底部对话输入框）
  const shortBottom = computeModelPopoverLayout({
    anchorRect: { top: 430, bottom: 460, left: 120, right: 320 },
    viewportWidth: 768,
    viewportHeight: 488,
  });
  assertInsideViewport(shortBottom, 768, 488);

  // 4. 560×400（实测裁切场景：窄且矮）
  const tinyWelcome = computeModelPopoverLayout({
    anchorRect: { top: 220, bottom: 250, left: 40, right: 200 },
    viewportWidth: 560,
    viewportHeight: 400,
  });
  assertInsideViewport(tinyWelcome, 560, 400);
  assert.equal(tinyWelcome.isNarrow, true);
  assert.equal(tinyWelcome.isCentered, true);

  // 5. 560×400（极靠底输入框）
  const tinyBottom = computeModelPopoverLayout({
    anchorRect: { top: 350, bottom: 380, left: 40, right: 200 },
    viewportWidth: 560,
    viewportHeight: 400,
  });
  assertInsideViewport(tinyBottom, 560, 400);
  assert.equal(tinyBottom.isNarrow, true);

  // 6. 500×320（极端矮小窗口）
  const extreme = computeModelPopoverLayout({
    anchorRect: { top: 180, bottom: 210, left: 20, right: 160 },
    viewportWidth: 500,
    viewportHeight: 320,
  });
  assertInsideViewport(extreme, 500, 320);
  assert.equal(extreme.isCentered, true);
  assert.equal(extreme.isCompactHeight, true);
});

test("P1-1: 已有普通供应商但未建立 Magpie 供应商时保留独立精简 Magpie 探测与同步入口", () => {
  const src = read("../src/components/settings/ModelsSecurityTab.tsx");
  assert.match(src, /const renderMagpieQuickStrip = \(\) => \(/u);
  assert.match(src, /showMagpie && !currentMagpieProvider &&/u);
  assert.match(src, /\{models\.length > 0 && renderMagpieQuickStrip\(\)\}/u);
  assert.match(src, /aria-label="Magpie 本地路由快速接入"/u);
  assert.match(src, /onClick=\{\(\) => void handleProbeMagpie\(\)\}/u);
  assert.match(src, /onClick=\{\(\) => void handleToggleMagpieManager\(\)\}/u);
});

test("P2-1: 设置页供应商搜索与右侧详情严格联动并在零结果时渲染空状态", () => {
  const src = read("../src/components/settings/ModelsSecurityTab.tsx");
  assert.match(
    src,
    /const activeProvider = useMemo\(\s*\(\) => filteredProviders\.find\(\(item\) => item\.id === selectedProviderId\) \?\? filteredProviders\[0\] \?\? null,\s*\[filteredProviders, selectedProviderId\]\s*\);/u
  );
  assert.match(src, /prov-detail-pane prov-detail-empty/u);
  assert.match(src, /未找到匹配「\$\{providerSearch\.trim\(\)\}」的供应商或模型/u);
  assert.match(src, /onClick=\{\(\) => setProviderSearch\(""\)\}/u);
});

test("P2-2: SettingsModal 恢复 is-harness-settings 布局类并保留统一窗口尺寸", () => {
  const modal = read("../src/components/SettingsModal.tsx");
  const slimCss = read("../src/styles/workbench-slim.css");
  assert.match(modal, /is-harness-settings/u);
  assert.match(slimCss, /\.modal-shell,\s*\.modal-shell\.is-harness-settings\s*\{[^}]*max-width:\s*1040px;/s);
});

test("Magpie 模型显示精简：triggerLabel 与 displayName 仅展示纯净名称，不附加 routing group 后缀", () => {
  const provider = {
    id: "magpie-local",
    name: "Magpie 本地",
    apiType: "openai-compatible",
    baseUrl: "http://127.0.0.1:3425/v1",
    models: ["group/deepseek-v4", "group/balanced", "group/workbuddy"],
  };
  const magpieMap = new Map([
    [
      "group/deepseek-v4",
      {
        id: "group/deepseek-v4",
        displayName: "DeepSeek V4.1 Flash",
        isRoutingGroup: true,
      },
    ],
    [
      "group/balanced",
      {
        id: "group/balanced",
        displayName: "Balanced · routing group",
        isRoutingGroup: true,
      },
    ],
  ]);

  const case1 = resolveModelOptionMeta(provider, "group/deepseek-v4", magpieMap);
  assert.equal(case1.displayName, "DeepSeek V4.1 Flash");
  assert.equal(case1.triggerLabel, "DeepSeek V4.1 Flash");
  assert.equal(case1.isRoutingGroup, true);

  const case2 = resolveModelOptionMeta(provider, "group/balanced", magpieMap);
  assert.equal(case2.displayName, "Balanced");
  assert.equal(case2.triggerLabel, "Balanced");
  assert.equal(case2.isRoutingGroup, true);

  const case3 = resolveModelOptionMeta(provider, "group/workbuddy", magpieMap);
  assert.equal(case3.displayName, "workbuddy");
  assert.equal(case3.triggerLabel, "workbuddy");
  assert.equal(case3.isRoutingGroup, true);
});
